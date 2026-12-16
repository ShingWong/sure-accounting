// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AccountingError,
  AccountingStore,
  applySchema,
  createAccountingStore,
  createFakeAiPort,
  createFakeBrainPort,
  createFakeMailPort,
  createFakeWormPort,
  importOptionalModule,
  initCoreBook,
  openDriver,
  readSchemaVersionSafe,
  schemaStatus,
} from "../dist/index.js";

test("simple default init creates exactly the 7 core tables and zero advanced tables", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-unit-"));
  try {
    const driver = await openDriver({ engine: "sqlite", path: join(dir, "book.db") });
    try {
      const init = await initCoreBook(driver);
      assert.equal(init.engine, "sqlite");
      assert.deepEqual(init.modules, ["core"]);
      assert.equal(init.tables.length, 7);
      assert.deepEqual(init.tables, [
        "books",
        "commodities",
        "accounts",
        "accounting_periods",
        "transactions",
        "splits",
        "metadata_slots",
      ]);
      assert.equal(await readSchemaVersionSafe(driver), 1);
      const tables = await driver.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      );
      assert.deepEqual(
        tables.map((row) => String(row.name)),
        [...init.tables].sort(),
      );
      const books = await driver.query("SELECT COUNT(*) AS n FROM books");
      assert.equal(Number(books[0].n), 1);
      const commodities = await driver.query("SELECT COUNT(*) AS n FROM commodities");
      assert.equal(Number(commodities[0].n), 1);
      // Running init again is idempotent and does not seed duplicate rows.
      const second = await initCoreBook(driver);
      assert.equal(second.seeded, false);
      assert.equal(second.bookId, init.bookId);
      const booksAgain = await driver.query("SELECT COUNT(*) AS n FROM books");
      assert.equal(Number(booksAgain[0].n), 1);
      const status = await schemaStatus(driver);
      assert.equal(status.schemaVersion, 1);
      assert.equal(status.expectedVersion, 1);
    } finally {
      await driver.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opt-in schema modules apply all documented tables idempotently", async () => {
  const driver = await openDriver({ engine: "sqlite", path: ":memory:" });
  try {
    const rendered = await applySchema(driver, { profile: "all" });
    assert.equal(rendered.modules.length, 7);
    assert.equal(rendered.tables.length, 38);
    const tables = await driver.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const names = tables.map((row) => String(row.name));
    for (const expected of [
      "companies",
      "users",
      "user_mfa",
      "company_memberships",
      "sure_state_sessions",
      "sure_state_leases",
      "audit_events",
      "worm_archives",
      "worm_backup_epochs",
      "worm_backup_manifests",
      "attachments",
      "prices",
      "lots",
      "scheduled_transactions",
      "recurrences",
      "ai_proposals",
    ]) {
      assert.ok(names.includes(expected), `missing ${expected}`);
    }
    assert.equal(names.includes("sessions"), false);
    assert.equal(names.includes("resource_locks"), false);
    // Second migration is idempotent.
    const again = await applySchema(driver, { profile: "all" });
    assert.equal(again.tables.length, 38);
    const store = createAccountingStore(driver);
    assert.ok(store instanceof AccountingStore);
  } finally {
    await driver.close();
  }
});

test("deterministic offline ports: WORM chain, mail, brain and draft-only AI", async () => {
  const worm = createFakeWormPort({ keyId: "test-k1" });
  const first = await worm.append({
    companyId: "default",
    bookId: "book-1",
    eventType: "tx.posted",
    payload: { txId: "t1", amount: "100/1" },
    occurredAt: "2026-01-01T00:00:00.000Z",
  });
  const second = await worm.append({
    companyId: "default",
    bookId: "book-1",
    eventType: "tx.posted",
    payload: { txId: "t2", amount: "-100/1" },
    occurredAt: "2026-01-01T00:00:01.000Z",
  });
  assert.equal(first.seqNo, 1n);
  assert.equal(second.seqNo, 2n);
  assert.equal(second.prevEntryHash, first.entryHash);
  assert.equal(first.signatures.length, 2);
  assert.deepEqual(first.signatures.map((sig) => sig.alg), ["ed25519", "ml-dsa-65"]);
  assert.deepEqual(await worm.head("book-1"), { seqNo: 2n, entryHash: second.entryHash });
  const verified = await worm.verify("book-1");
  assert.equal(verified.ok, true);
  assert.equal(verified.entries, 2);

  const mail = createFakeMailPort();
  const inbound = mail.queueInbound({
    from: "vendor@example.test",
    subject: "Receipt",
    attachments: [{ filename: "r.pdf", mimeType: "application/pdf", contentBase64: "aGVsbG8=" }],
  });
  assert.equal(inbound.attachments[0].sha256.length, 64);
  await mail.send({ from: "a@example.test", to: "b@example.test", subject: "Invoice", text: "hello" });
  assert.equal(mail.sent.length, 1);
  assert.equal((await mail.ingest()).length, 1);

  const brain = createFakeBrainPort({
    episodes: [{ id: "e1", subject: "Vendor ACME", summary: "Coded to COGS", tags: ["acme"], companyId: "default" }],
    dossiers: { ACME: { paymentTerms: "net30", companyId: "default" } },
  });
  assert.equal((await brain.recall("acme", { companyId: "default" })).length, 1);
  assert.equal((await brain.recall("acme", { companyId: "other-co" })).length, 0);
  assert.deepEqual(await brain.ask("ACME", { companyId: "default" }), { paymentTerms: "net30", companyId: "default" });
  assert.equal(await brain.ask("ACME", { companyId: "other-co" }), null);
  await assert.rejects(() => brain.recall("acme"), (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS");

  const ai = createFakeAiPort();
  const proposal = await ai.propose({
    companyId: "default",
    skill: "categorize",
    sourceAttachmentId: "att-1",
    input: { memo: "coffee" },
  });
  assert.equal(proposal.draftOnly, true);
  assert.equal(proposal.status, "pending");
  assert.equal(proposal.confidenceNum, 1n);
  assert.equal(proposal.confidenceDenom, 1n);
});

test("optional module loader fails closed with stable error codes", async () => {
  await assert.rejects(
    () => importOptionalModule("@shing.wong/not-installed-optional", "E_MAIL_DISABLED"),
    (error) => error instanceof AccountingError && error.code === "E_MAIL_DISABLED",
  );
});
