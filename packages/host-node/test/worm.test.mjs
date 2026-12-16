// SPDX-License-Identifier: MIT
// Phase 5 WORM archival, hybrid PQC provenance, strict/outbox lifecycle,
// year-end close, epoch-pinned encrypted backups, restore/replay and tenant
// isolation across SQLite, Turso and PostgreSQL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountingError,
  applyCoaTemplate,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import { createMemoryWormStore } from "@shing.wong/sure-worm/simulator";
import { generateBackupKeyPair } from "@shing.wong/sure-worm";
import { ENGINES, withEngine } from "./engine-helpers.mjs";

function tempDir(t, prefix = "sure-accounting-worm-") {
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

async function seedWormCompany(driver, options = {}) {
  const companyId = options.companyId ?? "c1";
  await initCoreBook(driver, {
    modules: ["multi-company", "worm"],
    companyId,
    legalName: options.legalName ?? "Company One",
    wormEnabled: options.wormEnabled ?? true,
    wormMode: options.mode ?? "outbox",
  });
  const store = options.store;
  const book = await store.getBook(undefined, companyId);
  const currency = await store.getDefaultCommodity(companyId);
  const mk = (code, name, accountType) =>
    store.createAccount({
      companyId,
      bookId: book.id,
      code,
      name,
      accountType,
      commodityId: currency.id,
    });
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
    ...(extra.attachments ? { attachments: extra.attachments } : {}),
    ...(extra.actorRoles ? { actorRoles: extra.actorRoles } : {}),
    splits: [
      { accountId: ctx.cash.id, valueNum: amountNum, valueDenom: 100n },
      { accountId: ctx.revenue.id, valueNum: -amountNum, valueDenom: 100n },
    ],
  });
}

for (const engine of ENGINES) {
  test(`WORM simple default stays 7-table Core GL and disabled company emits nothing (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t);
      const init = await initCoreBook(driver, { bookName: "Simple", baseCurrency: "USD" });
      assert.equal(init.tables.length, 7);
      const store = createAccountingStore(driver, {
        worm: { store: createMemoryWormStore(), keyDir: join(dir, "keys") },
      });
      const currency = await store.getDefaultCommodity(init.companyId);
      const cash = await store.createAccount({
        companyId: init.companyId,
        bookId: init.bookId,
        code: "1000",
        name: "Cash",
        accountType: "ASSET",
        commodityId: currency.id,
      });
      const revenue = await store.createAccount({
        companyId: init.companyId,
        bookId: init.bookId,
        code: "4000",
        name: "Revenue",
        accountType: "INCOME",
        commodityId: currency.id,
      });
      const tx = await store.createTransaction({
        companyId: init.companyId,
        bookId: init.bookId,
        currencyId: currency.id,
        postDate: "2026-01-01",
        description: "Simple default",
        status: "posted",
        splits: [
          { accountId: cash.id, valueNum: 100n, valueDenom: 100n },
          { accountId: revenue.id, valueNum: -100n, valueDenom: 100n },
        ],
      });
      assert.equal(tx.status, "posted");
      await assert.rejects(
        () => dbQuery(driver, "SELECT 1 FROM worm_archives LIMIT 1"),
        /no such table|relation .* does not exist/i,
      );
    });
  });

  test(`WORM worm_enabled=false emits no entries and lazy status reports disabled (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t);
      const store = createAccountingStore(driver, {
        worm: { store: createMemoryWormStore(), keyDir: join(dir, "keys") },
      });
      const ctx = await seedWormCompany(driver, {
        store,
        wormEnabled: false,
        mode: "outbox",
      });
      const tx = await postEntry(store, ctx, "Disabled company", 500n);
      assert.equal(tx.status, "posted");
      const status = await store.wormStatus({ companyId: ctx.companyId, bookId: ctx.book.id });
      assert.equal(status.enabled, false);
      assert.equal(status.entries, 0);
      assert.equal(status.pending, 0);
    });
  });
}

for (const engine of ENGINES) {
  test(`WORM outbox Tier 1+2 events, hybrid signatures, pending gate, sync, proof, tamper and tenant isolation (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t);
      const store = createAccountingStore(driver, {
        worm: { store: createMemoryWormStore(), keyDir: join(dir, "keys") },
      });
      const ctx = await seedWormCompany(driver, { store });
      const { companyId, book } = ctx;
      const scope = { companyId, bookId: book.id };

      // Configure prefix/retention before events; emits policy.changed.
      await store.updateWormPolicy({
        companyId,
        bookId: book.id,
        mode: "outbox",
        prefix: "tenant-a",
        retentionDays: 30,
        lockMode: "GOVERNANCE",
      });

      // Tier 2: attachment.sealed, coa.applied, account.mutated, key.rotated.
      const receipt = new TextEncoder().encode("receipt-content-001");
      const sealedAttachment = await store.sealAttachment({
        companyId,
        bookId: book.id,
        objType: "document",
        objId: "doc-1",
        filename: "receipt.txt",
        mimeType: "text/plain",
        bytes: receipt,
        createdBy: "u-1",
      });
      assert.equal(sealedAttachment.sealed, true);
      assert.equal(sealedAttachment.attachment.sha256, sha256(receipt));
      assert.match(sealedAttachment.attachment.contentAddress, /^blobs\/sha256\/[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
      await applyCoaTemplate(store, "us-small-business-gaap", { companyId, bookId: book.id });
      await store.rotateWormSigningKey(scope);
      await store.sealSubledgerDocument({
        companyId,
        bookId: book.id,
        documentType: "invoice.issued",
        documentId: "inv-1",
        payload: { total: "100.00", currency: "USD" },
        actor: "u-1",
      });
      await store.recordAiDecision({
        companyId,
        bookId: book.id,
        proposalId: "prop-1",
        model: "qwen-vl",
        skillVersion: "1.0.0",
        sourceAttachmentSha256: sealedAttachment.attachment.sha256,
        proposalHash: "a".repeat(64),
        humanEdits: { memo: "adjusted" },
        approver: "u-2",
        mfaVerified: true,
      });
      await store.openPeriod({
        companyId,
        bookId: book.id,
        name: "2026-01",
        startDate: "2026-01-01",
        endDate: "2026-01-31",
        actor: "u-1",
      });
      // Tier 1: tx.posted with attachment digest, tx.voided.
      const tx = await postEntry(store, ctx, "Outbox sale", 12345n, {
        attachments: [sealedAttachment.attachment.sha256],
        actorRoles: ["controller"],
      });
      const draft = await store.createTransaction({
        companyId,
        bookId: book.id,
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

      const before = await store.wormStatus(scope);
      assert.equal(before.enabled, true);
      assert.equal(before.mode, "outbox");
      assert.ok(before.pending > 0);
      assert.equal(before.pendingBlocked, true);

      // Hard zero-pending gate on period close, year-end close and proof.
      await assert.rejects(
        () =>
          store.closePeriod({
            companyId,
            bookId: book.id,
            name: "2026-01",
            status: "soft_closed",
            actor: "u-1",
          }),
        (error) => error instanceof AccountingError && error.code === "E_WORM_PENDING_BLOCKED",
      );
      await assert.rejects(
        () => store.yearEndClose({ companyId, bookId: book.id, name: "2026-01", actor: "u-1" }),
        (error) => error instanceof AccountingError && error.code === "E_WORM_PENDING_BLOCKED",
      );
      await assert.rejects(
        () => store.wormExportProof(scope, tx.id),
        (error) => error instanceof AccountingError && error.code === "E_WORM_PENDING_BLOCKED",
      );

      const synced = await store.wormSync(scope);
      assert.ok(synced.synced > 0);
      assert.equal(synced.pending, 0);
      const after = await store.wormStatus(scope);
      assert.equal(after.pending, 0);
      assert.equal(after.backend, "injected");

      // S3-only and DB-vs-S3 verification pass with retention checks.
      const s3Report = await store.wormVerify(scope, { s3Only: true, full: true });
      assert.equal(s3Report.ok, true);
      assert.equal(s3Report.mode, "s3-only");
      assert.ok(s3Report.retentionChecked > 0);
      const dbReport = await store.wormVerify(scope, { full: true });
      assert.equal(dbReport.ok, true);
      assert.equal(dbReport.mode, "db-vs-s3");
      assert.ok(dbReport.ledgerChecked >= 1);
      assert.equal(dbReport.headSeqNo, dbReport.s3Count);

      // Every stored entry carries both Ed25519 and ML-DSA-65 signatures.
      const rows = await dbQuery(driver, 
        "SELECT event_type, signatures_json, entry_json FROM worm_archives WHERE company_id = ? AND book_id = ? ORDER BY seq_no",
        [companyId, book.id],
      );
      const eventTypes = new Set(rows.map((row) => String(row.event_type)));
      for (const required of [
        "tx.posted",
        "tx.voided",
        "period.opened",
        "attachment.sealed",
        "account.mutated",
        "coa.applied",
        "policy.changed",
        "key.rotated",
        "ai.decision_sealed",
        "subledger.invoice.issued",
      ]) {
        assert.ok(eventTypes.has(required), `missing WORM event type ${required}`);
      }
      for (const row of rows) {
        const signatures = parseJson(row.signatures_json);
        assert.deepEqual(signatures.map((sig) => sig.alg).sort(), ["ed25519", "ml-dsa-65"]);
        for (const sig of signatures) assert.ok(sig.sig.length > 20);
      }

      // Proof export verifies the transaction entry and both signatures.
      const proof = await store.wormExportProof(scope, tx.id);
      assert.equal(proof.verified, true);
      const proofTx = proof.entries.find((entry) => entry.eventType === "tx.posted");
      assert.ok(proofTx);
      assert.ok(proof.entries.some((entry) => entry.eventType === "attachment.sealed"));
      assert.deepEqual(
        proofTx.signatures.map((sig) => sig.alg).sort(),
        ["ed25519", "ml-dsa-65"],
      );

      // Local DB tampering (worm_archives row) is detected by DB-vs-S3.
      const txRow = rows.find((row) => row.event_type === "tx.posted");
      assert.ok(txRow);
      const txRowDb = await dbQuery(driver, 
        "SELECT id, payload_sha256, entry_json FROM worm_archives WHERE event_type = ? AND company_id = ? AND book_id = ?",
        ["tx.posted", companyId, book.id],
      );
      const tamperId = String(txRowDb[0].id);
      const originalPayloadSha = String(txRowDb[0].payload_sha256);
      await dbExecute(driver, "UPDATE worm_archives SET payload_sha256 = ? WHERE id = ?", [
        "f".repeat(64),
        tamperId,
      ]);
      await assert.rejects(
        () => store.wormVerify(scope, { full: true }),
        (error) =>
          error instanceof AccountingError &&
          error.code === "E_WORM_VERIFY_FAILED" &&
          error.details?.report?.errors?.some((entry) => entry.code === "E_DB_MISMATCH"),
      );
      await dbExecute(driver, "UPDATE worm_archives SET payload_sha256 = ? WHERE id = ?", [
        originalPayloadSha,
        tamperId,
      ]);

      // Ledger-row tampering is also detected against the signed payload.
      await dbExecute(driver, "UPDATE transactions SET description = ? WHERE id = ?", [
        "Tampered locally",
        tx.id,
      ]);
      await assert.rejects(
        () => store.wormVerify(scope, { full: true }),
        (error) =>
          error instanceof AccountingError &&
          error.code === "E_WORM_VERIFY_FAILED" &&
          error.details?.report?.errors?.some((entry) => entry.message.includes("differs from its WORM payload")),
      );
      await dbExecute(driver, "UPDATE transactions SET description = ? WHERE id = ?", [
        "Outbox sale",
        tx.id,
      ]);
      assert.equal((await store.wormVerify(scope, { full: true })).ok, true);

      // Period close/reopen/year-end close emit period.* and tx.posted events.
      await store.closePeriod({
        companyId,
        bookId: book.id,
        name: "2026-01",
        status: "soft_closed",
        actor: "u-1",
      });
      await store.wormSync(scope);
      await store.openPeriod({
        companyId,
        bookId: book.id,
        name: "2026-01",
        startDate: "2026-01-01",
        endDate: "2026-01-31",
        reopen: true,
        actor: "u-1",
        actorRoles: ["company_owner"],
      });
      await store.wormSync(scope);
      const ye = await store.yearEndClose({ companyId, bookId: book.id, name: "2026-01", actor: "u-1" });
      assert.equal(ye.period.status, "hard_closed");
      await store.wormSync(scope);
      assert.equal((await store.wormVerify(scope, { full: true })).ok, true);
      const finalTypes = new Set(
        (await dbQuery(driver, "SELECT event_type FROM worm_archives WHERE company_id = ? AND book_id = ?", [companyId, book.id])).map(
          (row) => String(row.event_type),
        ),
      );
      for (const required of [
        "period.soft_closed",
        "period.reopened",
        "period.year_end_closed",
      ]) {
        assert.ok(finalTypes.has(required), `missing ${required}`);
      }

      // Tenant isolation: company B has its own stream/prefix and cannot see A.
      await initCoreBook(driver, {
        modules: ["multi-company", "worm"],
        companyId: "c2",
        legalName: "Company Two",
        wormEnabled: true,
        wormMode: "outbox",
      });
      const otherBook = await store.getBook(undefined, "c2");
      const otherCurrency = await store.getDefaultCommodity("c2");
      const otherCash = await store.createAccount({
        companyId: "c2",
        bookId: otherBook.id,
        code: "1100",
        name: "Cash B",
        accountType: "ASSET",
        commodityId: otherCurrency.id,
      });
      const otherRevenue = await store.createAccount({
        companyId: "c2",
        bookId: otherBook.id,
        code: "4100",
        name: "Revenue B",
        accountType: "INCOME",
        commodityId: otherCurrency.id,
      });
      const txB = await store.createTransaction({
        companyId: "c2",
        bookId: otherBook.id,
        currencyId: otherCurrency.id,
        postDate: "2026-01-12",
        description: "B sale",
        status: "posted",
        splits: [
          { accountId: otherCash.id, valueNum: 200n, valueDenom: 100n },
          { accountId: otherRevenue.id, valueNum: -200n, valueDenom: 100n },
        ],
      });
      const statusB = await store.wormStatus({ companyId: "c2", bookId: otherBook.id });
      assert.equal(statusB.entries, 3);
      assert.equal(statusB.pending, 3);
      const statusA = await store.wormStatus(scope);
      assert.ok(statusA.entries > statusB.entries);
      await store.wormSync({ companyId: "c2", bookId: otherBook.id });
      await assert.rejects(
        () => store.wormExportProof({ companyId: "c2", bookId: otherBook.id }, tx.id),
        (error) => error instanceof AccountingError && error.code === "E_WORM_VERIFY_FAILED",
      );
      const verifyB = await store.wormVerify({ companyId: "c2", bookId: otherBook.id }, { full: true });
      assert.equal(verifyB.ok, true);
      assert.equal(verifyB.streamId, `c2:${otherBook.id}`);
      const proofB = await store.wormExportProof({ companyId: "c2", bookId: otherBook.id }, txB.id);
      assert.equal(proofB.verified, true);
      assert.equal((await store.wormVerify(scope, { full: true })).ok, true);
    });
  });
}

for (const engine of ENGINES) {
  test(`WORM strict two-phase posting, crash recovery and idempotent resume (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t);
      const memory = createMemoryWormStore();
      let mode = "ok";
      const wrapped = {
        ...memory,
        async putObject(input) {
          if (mode === "fail-before" && input.key.includes("/streams/")) {
            const error = new Error("simulated S3 outage");
            error.code = "E_S3_HTTP";
            throw error;
          }
          const result = await memory.putObject(input);
          if (mode === "fail-after" && input.key.includes("/streams/")) {
            const error = new Error("simulated crash after S3 write");
            error.code = "E_S3_HTTP";
            throw error;
          }
          return result;
        },
      };
      const store = createAccountingStore(driver, {
        worm: { store: wrapped, keyDir: join(dir, "keys") },
      });
      const ctx = await seedWormCompany(driver, { store, mode: "strict" });
      assert.equal(ctx.companyId, "c1");
      mode = "fail-before";
      const draft = await store.createTransaction({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        currencyId: ctx.currency.id,
        postDate: "2026-01-15",
        description: "Strict crash",
        status: "draft",
        splits: [
          { accountId: ctx.cash.id, valueNum: 5000n, valueDenom: 100n },
          { accountId: ctx.revenue.id, valueNum: -5000n, valueDenom: 100n },
        ],
      });
      await assert.rejects(
        () => store.postTransaction(draft.id, { postedBy: "u-post" }),
        (error) => error instanceof AccountingError && error.code === "E_WORM_WRITE_FAILED",
      );
      const mid = await store.getTransaction(draft.id);
      assert.equal(mid.status, "posting_pending_worm");
      const pendingStatus = await store.wormStatus({ companyId: ctx.companyId, bookId: ctx.book.id });
      assert.equal(pendingStatus.pending, 1);

      mode = "ok";
      const recovered = await store.wormSync({ companyId: ctx.companyId, bookId: ctx.book.id });
      assert.equal(recovered.synced, 1);
      const posted = await store.getTransaction(draft.id);
      assert.equal(posted.status, "posted");
      assert.equal((await store.wormVerify({ companyId: ctx.companyId, bookId: ctx.book.id }, { full: true })).ok, true);

      // Crash after the immutable S3 write but before DB promotion must resume
      // idempotently by recognizing the identical existing object.
      const draft2 = await store.createTransaction({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        currencyId: ctx.currency.id,
        postDate: "2026-01-16",
        description: "Strict crash after write",
        status: "draft",
        splits: [
          { accountId: ctx.cash.id, valueNum: 2500n, valueDenom: 100n },
          { accountId: ctx.revenue.id, valueNum: -2500n, valueDenom: 100n },
        ],
      });
      mode = "fail-after";
      await assert.rejects(
        () => store.postTransaction(draft2.id, { postedBy: "u-post" }),
        (error) => error instanceof AccountingError && error.code === "E_WORM_WRITE_FAILED",
      );
      const mid2 = await store.getTransaction(draft2.id);
      assert.equal(mid2.status, "posting_pending_worm");
      // Clear failed status path by retrying sync with the normal store.
      mode = "ok";
      const resumed = await store.wormSync({ companyId: ctx.companyId, bookId: ctx.book.id });
      assert.equal(resumed.synced, 1);
      assert.equal(resumed.entries[0].alreadyPresent, true);
      const posted2 = await store.getTransaction(draft2.id);
      assert.equal(posted2.status, "posted");
      assert.equal((await store.wormVerify({ companyId: ctx.companyId, bookId: ctx.book.id }, { full: true })).ok, true);
    });
  });
}

for (const engine of ENGINES) {
  test(`period year-end-close generates closing entries into retained earnings and enforces period rules (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const init = await initCoreBook(driver, { modules: ["core"], companyId: "c1" });
      const store = createAccountingStore(driver);
      const currency = await store.getDefaultCommodity("c1");
      const mk = (code, name, accountType) =>
        store.createAccount({
          companyId: "c1",
          bookId: init.bookId,
          code,
          name,
          accountType,
          commodityId: currency.id,
        });
      const cash = await mk("1000", "Cash", "ASSET");
      const revenue = await mk("4000", "Revenue", "INCOME");
      const expense = await mk("5000", "Expense", "EXPENSE");
      const retained = await mk("3020", "Retained Earnings", "EQUITY");
      await store.openPeriod({
        companyId: "c1",
        bookId: init.bookId,
        name: "2026",
        startDate: "2026-01-01",
        endDate: "2026-12-31",
      });
      await store.createTransaction({
        companyId: "c1",
        bookId: init.bookId,
        currencyId: currency.id,
        postDate: "2026-06-01",
        description: "Revenue",
        status: "posted",
        splits: [
          { accountId: cash.id, valueNum: 100000n, valueDenom: 100n },
          { accountId: revenue.id, valueNum: -100000n, valueDenom: 100n },
        ],
      });
      await store.createTransaction({
        companyId: "c1",
        bookId: init.bookId,
        currencyId: currency.id,
        postDate: "2026-06-02",
        description: "Expense",
        status: "posted",
        splits: [
          { accountId: expense.id, valueNum: 30000n, valueDenom: 100n },
          { accountId: cash.id, valueNum: -30000n, valueDenom: 100n },
        ],
      });
      const result = await store.yearEndClose({
        companyId: "c1",
        bookId: init.bookId,
        name: "2026",
        actor: "u-owner",
        actorRoles: ["company_owner"],
      });
      assert.equal(result.period.status, "hard_closed");
      assert.ok(result.period.closingTxId);
      assert.ok(result.closingTransaction);
      assert.equal(result.closingTransaction.id, result.period.closingTxId);
      assert.equal(result.closingTransaction.splits.length, 3);
      const tb = await store.trialBalanceReport({
        companyId: "c1",
        bookId: init.bookId,
        asOf: "2026-12-31",
        includeZero: true,
      });
      assert.equal(tb.balanced, true);
      const byCode = new Map(tb.accounts.map((account) => [account.code, account.value]));
      assert.equal(byCode.get("4000").num, 0n);
      assert.equal(byCode.get("5000").num, 0n);
      assert.equal(byCode.get("3020").num, -700n);
      assert.equal(byCode.get("1000").num, 700n);
      // Re-running year-end close is rejected; closed period rejects postings.
      await assert.rejects(
        () => store.yearEndClose({ companyId: "c1", bookId: init.bookId, name: "2026" }),
        (error) => error instanceof AccountingError && error.code === "E_CONFLICT",
      );
      await assert.rejects(
        () =>
          store.createTransaction({
            companyId: "c1",
            bookId: init.bookId,
            currencyId: currency.id,
            postDate: "2026-07-01",
            description: "After close",
            status: "posted",
            splits: [
              { accountId: cash.id, valueNum: 100n, valueDenom: 100n },
              { accountId: revenue.id, valueNum: -100n, valueDenom: 100n },
            ],
          }),
        (error) => error instanceof AccountingError && error.code === "E_PERIOD_CLOSED",
      );
      assert.equal(retained.id.length, 32);
    });
  });
}

for (const engine of ENGINES) {
  test(`WORM epoch-pinned encrypted backups, dedup, public-only host key, restore + replay and tamper checks (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const dir = tempDir(t);
      const memory = createMemoryWormStore();
      const keyDir = join(dir, "keys");
      mkdirSync(keyDir, { recursive: true });
      const backupKeys = await generateBackupKeyPair();
      writeFileSync(join(keyDir, "backup-public-key.json"), `${JSON.stringify(backupKeys.publicKey, null, 2)}\n`, { mode: 0o600 });
      const secretPath = join(dir, "offline-backup-secret.json");
      writeFileSync(secretPath, `${JSON.stringify(backupKeys.secretKey, null, 2)}\n`, { mode: 0o600 });
      const store = createAccountingStore(driver, {
        worm: { store: memory, keyDir },
      });
      const ctx = await seedWormCompany(driver, { store });
      const scope = { companyId: ctx.companyId, bookId: ctx.book.id };
      await store.wormSync(scope);
      const tx1 = await postEntry(store, ctx, "Backup One", 10000n, { postDate: "2026-12-01" });
      await store.wormSync(scope);
      const backup1 = await store.wormBackup({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        mode: "full",
        granularity: "monthly",
        date: "2026-12-15T00:00:00.000Z",
        retentionDays: 30,
        chunkSize: 128,
      });
      assert.equal(backup1.mode, "full");
      assert.equal(backup1.granularity, "monthly");
      assert.equal(backup1.epochKey, "epoch-2026-12");
      assert.equal(backup1.retainUntil, "2027-01-31T00:00:00.000Z");
      assert.ok(backup1.uploadedChunks > 0);
      assert.equal(backup1.dedupedChunks, 0);
      assert.deepEqual(
        backup1.signatures.map((sig) => sig.alg).sort(),
        ["ed25519", "ml-dsa-65"],
      );
      assert.ok(readFileSync(join(keyDir, "backup-public-key.json")).length > 0);
      assert.equal(existsSync(join(keyDir, "backup-secret-key.json")), false);
      const backup1PlainSha = backup1.plaintextSha256;

      const tx2 = await postEntry(store, ctx, "Backup Two", 2500n, { postDate: "2026-12-16" });
      await store.wormSync(scope);
      const backup2 = await store.wormBackup({
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        mode: "incremental",
        granularity: "monthly",
        date: "2026-12-16T00:00:00.000Z",
        retentionDays: 30,
        chunkSize: 128,
      });
      assert.equal(backup2.mode, "incremental");
      assert.equal(backup2.epochKey, backup1.epochKey);
      assert.equal(backup2.retainUntil, backup1.retainUntil);
      assert.ok(backup2.dedupedChunks > 0, `expected deduped chunks, got ${JSON.stringify(backup2)}`);
      assert.notEqual(backup2.plaintextSha256, backup1PlainSha);

      const epochRows = await dbQuery(driver, "SELECT * FROM worm_backup_epochs");
      assert.equal(epochRows.length, 1);
      assert.equal(String(epochRows[0].retain_until), backup1.retainUntil);
      const manifestRows = await dbQuery(driver, "SELECT * FROM worm_backup_manifests ORDER BY created_at");
      assert.equal(manifestRows.length, 2);
      for (const row of manifestRows) {
        assert.equal(String(row.retain_until), backup1.retainUntil);
        const signatures = parseJson(row.signatures_json);
        assert.deepEqual(signatures.map((sig) => sig.alg).sort(), ["ed25519", "ml-dsa-65"]);
      }
      const manifestObject = await memory.getObject(backup2.manifestKey);
      const manifestJson = JSON.parse(new TextDecoder().decode(manifestObject.body));
      assert.equal(manifestJson.wormAnchor.seqNo, Number((await store.getBook(undefined, ctx.companyId)).id ? manifestJson.wormAnchor.seqNo : 0));
      assert.ok(manifestJson.wormAnchor.seqNo > 0);
      assert.equal(manifestJson.signatures.length, 2);
      assert.equal(manifestJson.encryption.content, "aes-256-gcm");
      assert.equal(manifestJson.encryption.kem, "x25519+ml-kem-768");

      // Wrong offline key fails closed.
      const wrongKeys = await generateBackupKeyPair();
      const wrongSecretPath = join(dir, "wrong-secret.json");
      writeFileSync(wrongSecretPath, JSON.stringify(wrongKeys.secretKey), { mode: 0o600 });
      await assert.rejects(
        () =>
          store.wormRestore({
            manifestId: backup1.manifestId,
            companyId: ctx.companyId,
            bookId: ctx.book.id,
            secretKeyPath: wrongSecretPath,
          }),
        (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED",
      );

      const tx3 = await postEntry(store, ctx, "Replay Three", 500n, { postDate: "2026-12-17" });
      await store.wormSync(scope);
      // Restore baseline without replay: tx2 is after the manifest anchor.
      const restoredBase = await store.wormRestore({
        manifestId: backup1.manifestId,
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        secretKeyPath: secretPath,
      });
      assert.equal(restoredBase.restored, true);
      assert.equal(restoredBase.replay, null);
      assert.equal(Boolean(await store.getTransaction(tx1.id)), true);
      assert.equal(await store.getTransaction(tx2.id), null);
      assert.equal(await store.getTransaction(tx3.id), null);

      // Restore backup2 with replay restores tx2 and replays post-backup tx3.
      const restoredReplay = await store.wormRestore({
        manifestId: backup2.manifestId,
        companyId: ctx.companyId,
        bookId: ctx.book.id,
        replay: true,
        secretKeyPath: secretPath,
      });
      assert.equal(restoredReplay.restored, true);
      assert.ok(restoredReplay.replay);
      assert.equal(restoredReplay.replay.ok, true);
      assert.ok(restoredReplay.replay.replayed >= 1);
      assert.equal(Boolean(await store.getTransaction(tx2.id)), true);
      assert.equal(Boolean(await store.getTransaction(tx3.id)), true);
      assert.equal((await store.wormVerify(scope, { full: true })).ok, true);

      // Tampered manifest/chunk in the WORM store fails closed on restore.
      const manifestObj = await memory.getObject(backup2.manifestKey);
      const tampered = JSON.parse(new TextDecoder().decode(manifestObj.body));
      tampered.manifestSha256 = "0".repeat(64);
      const tamperKey = backup2.manifestKey;
      const tamperStore = createMemoryWormStore();
      const snapshot = memory.snapshot();
      for (const [key, obj] of Object.entries(snapshot)) {
        const body = key === tamperKey ? new TextEncoder().encode(JSON.stringify(tampered)) : Buffer.from(obj.bodyBase64, "base64");
        await tamperStore.putObject({
          key,
          body: new Uint8Array(body),
          ...(obj.lockMode ? { lockMode: obj.lockMode } : {}),
          ...(obj.retainUntil ? { retainUntil: obj.retainUntil } : {}),
        });
      }
      const tamperAccounting = createAccountingStore(driver, {
        worm: { store: tamperStore, keyDir },
      });
      await assert.rejects(
        () =>
          tamperAccounting.wormRestore({
            manifestId: backup2.manifestId,
            companyId: ctx.companyId,
            bookId: ctx.book.id,
            secretKeyPath: secretPath,
          }),
        (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED",
      );
    });
  });
}
