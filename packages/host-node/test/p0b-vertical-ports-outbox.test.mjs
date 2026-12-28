// SPDX-License-Identifier: MIT
// Stage P0b contracts: canonical service-journal identity, F4 dual uniqueness,
// service principal auth + strict WORM rollback, transactional outbox crash
// recovery, capability-scoped Mode A ports + atomic rollback, scope CRUD, UI
// portalShell/Flag-ON dummy assets and Flag-OFF zero-vertical proofs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateTotp } from "@shing.wong/sure-state";
import {
  AccountingError,
  HttpAccountingAdapter,
  OutboxHttpError,
  applySchema,
  claimOutboxBatch,
  createAccountingAuth,
  createAccountingStore,
  createVerticalHostPorts,
  enqueueOutboxJournal,
  findServiceJournalByKey,
  initCoreBook,
  loadVerticalRegistry,
  openDriver,
  postServiceJournalInTransaction,
  processOutboxEntry,
  prunePostedOutbox,
  reconcileVerticalAccounting,
  replayDeadLetterEntry,
  requireCapability,
  runInExecutionContext,
} from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";
import {
  canonicalServiceJournalPayload,
  computeServiceJournalPayloadSha256,
  validateVerticalManifest,
} from "@shing.wong/sure-accounting-model/plugin";
import { withEngine } from "./engine-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const UI_DIR = resolve(REPO_ROOT, "ui", "dist");
const HAS_DUMMY = (await import("../dist/generated/vertical-registry.js")).REGISTERED_VERTICAL_IDS.includes("dummy");

if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

function tempDir(t, prefix = "sure-accounting-p0b-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function canonicalJournal(companyId, bookId, overrides = {}) {
  return {
    companyId,
    bookId,
    verticalId: "dummy",
    sourceEventId: "evt-default",
    idempotencyKey: "idem-default",
    entryDate: "2026-02-01",
    currency: "USD",
    description: "Generic vertical journal",
    splits: [
      { accountCode: "1000", direction: "debit", amount: "10" },
      { accountCode: "4000", direction: "credit", amount: "10" },
    ],
    ...overrides,
  };
}

async function seedCompany(driver, companyId = "p0b-co", options = {}) {
  const init = await initCoreBook(driver, {
    companyId,
    legalName: `Company ${companyId}`,
    bookName: `Book ${companyId}`,
    baseCurrency: "USD",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const store = createAccountingStore(driver);
  for (const account of [
    { code: "1000", name: "Operating Cash", accountType: "ASSET", normalBalance: "DEBIT" },
    { code: "2000", name: "Trust Escrow Cash", accountType: "ASSET", normalBalance: "DEBIT" },
    { code: "4000", name: "Revenue", accountType: "INCOME", normalBalance: "CREDIT" },
  ]) {
    await store.createAccount({
      companyId,
      bookId: init.bookId,
      commodityId: init.baseCurrencyId,
      ...account,
    });
  }
  return {
    companyId,
    bookId: init.bookId,
    currencyId: init.baseCurrencyId,
    store,
  };
}

function makeClient(base) {
  const jar = {};
  async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = { origin: base, ...(options.headers ?? {}) };
    const cookie = Object.entries(jar)
      .filter(([key]) => key !== "csrf")
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");
    if (cookie) headers.cookie = cookie;
    if (method !== "GET" && !options.noCsrf) {
      headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      if (options.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.body !== undefined ? { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) } : {}),
    });
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) jar[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, headers: response.headers, body, text };
  }
  async function login(email, password) {
    await request("/api/session");
    return request("/api/auth/login", { method: "POST", body: { email, password } });
  }
  async function enableMfa() {
    const enroll = await request("/api/mfa/enroll", { method: "POST", body: {} });
    assert.equal(enroll.status, 200, enroll.text);
    const code = generateTotp(enroll.body.data.secret, { time: Date.now() });
    const confirmed = await request("/api/mfa/confirm", { method: "POST", body: { code } });
    assert.equal(confirmed.status, 200, confirmed.text);
  }
  return { request, login, enableMfa, jar };
}

function expectErrorCode(code) {
  return (error) => error instanceof AccountingError && error.code === code;
}

async function countRows(driver, table, where = "", params = []) {
  let index = 0;
  const boundWhere =
    driver.engineName === "postgres"
      ? where.replace(/\?/g, () => `$${++index}`)
      : where;
  const rows = await driver.query(`SELECT COUNT(*) AS n FROM ${table}${boundWhere ? ` WHERE ${boundWhere}` : ""}`, params);
  return Number(rows[0]?.n ?? 0);
}

test("P0b Detail B: canonical posting identity exact rational hash, ordering and grouping", () => {
  const base = canonicalJournal("co", "book");
  const h1 = computeServiceJournalPayloadSha256({
    ...base,
    currency: "usd",
    splits: [
      { accountCode: "1000", direction: "debit", amount: "1/2", memo: " principal " },
      { accountCode: "4000", direction: "credit", amount: "0.50", memo: "revenue" },
    ],
  });
  const h2 = computeServiceJournalPayloadSha256({
    ...base,
    currency: "USD",
    splits: [
      { accountCode: "4000", direction: "credit", amount: { num: "2", denom: "4" }, memo: "revenue" },
      { accountCode: "1000", direction: "debit", amount: "0.5", memo: "principal" },
    ],
  });
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(h1, h2, "equivalent rational forms and reordered splits must hash identically");
  const canonical = canonicalServiceJournalPayload({
    ...base,
    splits: [
      { accountCode: "1000", direction: "debit", amount: "2/4", memo: "principal" },
      { accountCode: "1000", direction: "debit", amount: "1/2", memo: "principal" },
      { accountCode: "4000", direction: "credit", amount: "1" },
    ],
  });
  assert.deepEqual(
    canonical.splits.map((split) => [split.accountCode, split.direction, split.num, split.denom, split.memo]),
    [
      ["1000", "debit", "1", "2", "principal"],
      ["1000", "debit", "1", "2", "principal"],
      ["4000", "credit", "1", "1", ""],
    ],
  );
  const grouped = computeServiceJournalPayloadSha256({
    ...base,
    splits: [
      { accountCode: "1000", direction: "debit", amount: "1" },
      { accountCode: "4000", direction: "credit", amount: "1" },
    ],
  });
  const splitLines = computeServiceJournalPayloadSha256({
    ...base,
    splits: [
      { accountCode: "1000", direction: "debit", amount: "1/2" },
      { accountCode: "1000", direction: "debit", amount: "1/2" },
      { accountCode: "4000", direction: "credit", amount: "1" },
    ],
  });
  assert.notEqual(grouped, splitLines, "split line grouping must remain economically distinct");
  for (const amount of ["0", "-1", "0/5", { num: "-1", denom: "2" }]) {
    assert.throws(
      () =>
        computeServiceJournalPayloadSha256({
          ...base,
          splits: [
            { accountCode: "1000", direction: "debit", amount },
            { accountCode: "4000", direction: "credit", amount: "1" },
          ],
        }),
      /E_CLI_ARGS/,
    );
  }
});

for (const engine of ["sqlite", "turso", "postgres"]) {
  test(`P0b F4/Detail B: dual uniqueness replay/conflict across posting and outbox (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const seeded = await seedCompany(driver, `p0b-${engine}`);
      const input = canonicalJournal(seeded.companyId, seeded.bookId, {
        sourceEventId: "evt-f4-1",
        idempotencyKey: "idem-f4-1",
      });
      const run = (fn) =>
        runInExecutionContext(
          driver,
          { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "actor-1", now: new Date("2026-02-01T12:00:00.000Z") },
          fn,
        );
      const first = await run((ctx) =>
        postServiceJournalInTransaction(ctx, input, {
          store: seeded.store,
          servicePrincipalId: "sp-1",
          expectedCompanyId: seeded.companyId,
          expectedBookId: seeded.bookId,
          expectedVerticalId: "dummy",
          wormSchema: false,
        }),
      );
      assert.equal(first.replayed, false);
      assert.equal(first.status, "posted");
      assert.match(first.payloadSha256, /^[0-9a-f]{64}$/);
      const replay = await run((ctx) =>
        postServiceJournalInTransaction(ctx, input, {
          store: seeded.store,
          servicePrincipalId: "sp-1",
          expectedCompanyId: seeded.companyId,
          expectedBookId: seeded.bookId,
          expectedVerticalId: "dummy",
          wormSchema: false,
        }),
      );
      assert.equal(replay.replayed, true);
      assert.equal(replay.transactionId, first.transactionId);
      assert.equal(await countRows(driver, "transactions", "company_id = ?", [seeded.companyId]), 1);
      assert.equal(await countRows(driver, "service_journal_postings", "company_id = ?", [seeded.companyId]), 1);
      assert.equal(await countRows(driver, "splits", "company_id = ?", [seeded.companyId]), 2);
      assert.equal(await countRows(driver, "metadata_slots", "company_id = ?", [seeded.companyId]), 5);

      await assert.rejects(
        () =>
          run((ctx) =>
            postServiceJournalInTransaction(
              ctx,
              {
                ...input,
                splits: [
                  { accountCode: "1000", direction: "debit", amount: "11" },
                  { accountCode: "4000", direction: "credit", amount: "11" },
                ],
              },
              {
                store: seeded.store,
                servicePrincipalId: "sp-1",
                expectedCompanyId: seeded.companyId,
                expectedBookId: seeded.bookId,
                expectedVerticalId: "dummy",
                wormSchema: false,
              },
            ),
          ),
        expectErrorCode("E_CONFLICT"),
      );
      await assert.rejects(
        () =>
          run((ctx) =>
            postServiceJournalInTransaction(
              ctx,
              { ...input, sourceEventId: "evt-f4-1", idempotencyKey: "idem-f4-other" },
              {
                store: seeded.store,
                servicePrincipalId: "sp-1",
                expectedCompanyId: seeded.companyId,
                expectedBookId: seeded.bookId,
                expectedVerticalId: "dummy",
                wormSchema: false,
              },
            ),
          ),
        expectErrorCode("E_CONFLICT"),
      );

      const outboxInput = {
        ...input,
        sourceEventId: "out-evt-1",
        idempotencyKey: "out-idem-1",
      };
      const out1 = await run((ctx) => enqueueOutboxJournal(ctx, outboxInput));
      assert.equal(out1.replayed, false);
      const out2 = await run((ctx) => enqueueOutboxJournal(ctx, outboxInput));
      assert.equal(out2.replayed, true);
      assert.equal(out2.id, out1.id);
      assert.equal(await countRows(driver, "vertical_accounting_outbox", "company_id = ?", [seeded.companyId]), 1);
      await assert.rejects(
        () =>
          run((ctx) =>
            enqueueOutboxJournal(ctx, {
              ...outboxInput,
              splits: [
                { accountCode: "1000", direction: "debit", amount: "12" },
                { accountCode: "4000", direction: "credit", amount: "12" },
              ],
            }),
          ),
        expectErrorCode("E_CONFLICT"),
      );
      await assert.rejects(
        () =>
          run((ctx) =>
            enqueueOutboxJournal(ctx, {
              ...outboxInput,
              idempotencyKey: "out-idem-other",
            }),
          ),
        expectErrorCode("E_CONFLICT"),
      );
    });
  });
}

test("P0b outbox: transaction guard, PII guard, concurrent claims, lease reclaim, timeout GET-before-repost, dead-letter replay and pruning", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "outbox.db") });
  t.after(() => driver.close());
  const seeded = await seedCompany(driver, "outbox-co");
  const baseInput = canonicalJournal(seeded.companyId, seeded.bookId, {
    sourceEventId: "evt-outbox-1",
    idempotencyKey: "idem-outbox-1",
  });

  await assert.rejects(
    () =>
      enqueueOutboxJournal(
        { tx: driver, companyId: seeded.companyId, bookId: seeded.bookId, actorId: null, now: new Date(), operationId: "op" },
        baseInput,
      ),
    expectErrorCode("E_CLI_ARGS"),
  );
  await assert.rejects(
    () =>
      runInExecutionContext(driver, { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "a" }, (ctx) =>
        enqueueOutboxJournal(ctx, { ...baseInput, ssn: "123-45-6789" }),
      ),
    expectErrorCode("E_CLI_ARGS"),
  );
  await assert.rejects(
    () =>
      runInExecutionContext(driver, { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "a" }, (ctx) =>
        enqueueOutboxJournal(ctx, {
          ...baseInput,
          description: "Customer SSN 123-45-6789",
        }),
      ),
    expectErrorCode("E_CLI_ARGS"),
  );

  const enqueueMany = async (count, prefix = "c") => {
    const entries = [];
    for (let index = 0; index < count; index += 1) {
      entries.push(
        await runInExecutionContext(
          driver,
          { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "a", now: new Date("2026-02-01T00:00:00.000Z") },
          (ctx) =>
            enqueueOutboxJournal(ctx, {
              ...baseInput,
              sourceEventId: `${prefix}-evt-${index}`,
              idempotencyKey: `${prefix}-idem-${index}`,
            }),
        ),
      );
    }
    return entries;
  };
  const claimedEntries = await enqueueMany(4, "claim");
  const [batchA, batchB] = await Promise.all([
    claimOutboxBatch(driver, { workerId: "worker-a", leaseMs: 5_000, limit: 2, now: new Date("2026-02-01T00:01:00.000Z") }),
    claimOutboxBatch(driver, { workerId: "worker-b", leaseMs: 5_000, limit: 2, now: new Date("2026-02-01T00:01:00.000Z") }),
  ]);
  const allClaimed = [...batchA, ...batchB];
  assert.equal(new Set(allClaimed.map((entry) => entry.id)).size, allClaimed.length, "workers must never double-claim");
  assert.equal(allClaimed.length >= 1, true);
  // Reclaim all remaining rows and then expire the lease.
  const remaining = await claimOutboxBatch(driver, {
    workerId: "worker-c",
    leaseMs: 1_000,
    limit: 10,
    now: new Date("2026-02-01T00:01:00.000Z"),
  });
  assert.equal(new Set([...allClaimed, ...remaining].map((entry) => entry.id)).size, 4);
  const reclaimed = await claimOutboxBatch(driver, {
    workerId: "worker-d",
    leaseMs: 10_000,
    limit: 10,
    now: new Date("2026-02-01T00:01:06.000Z"),
  });
  assert.ok(reclaimed.length >= 1);
  assert.ok(reclaimed.every((entry) => entry.leaseOwner === "worker-d"));

  // Ambiguous timeout after remote commit: Worker 2 must GET before reposting.
  const timeoutEntry = await runInExecutionContext(
    driver,
    { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "a", now: new Date("2026-02-02T00:00:00.000Z") },
    (ctx) =>
      enqueueOutboxJournal(ctx, {
        ...baseInput,
        sourceEventId: "timeout-evt-1",
        idempotencyKey: "timeout-idem-1",
      }),
  );
  await driver.execute(`UPDATE vertical_accounting_outbox SET status = 'posted' WHERE id NOT IN (?, ?)`, [
    timeoutEntry.id,
    claimedEntries[0].id,
  ]);
  let postCalls = 0;
  let remoteReceipt = null;
  let getAvailable = false;
  let getCalls = 0;
  const adapter = {
    async postJournal() {
      postCalls += 1;
      remoteReceipt = {
        transactionId: "remote-tx-timeout",
        status: "posted",
        payloadSha256: timeoutEntry.payloadSha256,
      };
      const error = new Error("request timed out");
      error.name = "TimeoutError";
      error.code = "ETIMEDOUT";
      throw error;
    },
    async getJournalByIdempotencyKey() {
      getCalls += 1;
      if (!getAvailable) {
        const error = new Error("fetch failed");
        error.code = "ECONNRESET";
        throw error;
      }
      return remoteReceipt;
    },
  };
  const claimedTimeout = await claimOutboxBatch(driver, {
    workerId: "worker-1",
    leaseMs: 2_000,
    limit: 10,
    now: new Date("2026-02-02T00:00:00.000Z"),
  });
  const claimedEntry = claimedTimeout.find((entry) => entry.id === timeoutEntry.id);
  assert.ok(claimedEntry);
  const firstAttempt = await processOutboxEntry(driver, claimedEntry, adapter, {
    workerId: "worker-1",
    now: new Date("2026-02-02T00:00:00.000Z"),
    baseBackoffMs: 1_000,
    maxAttempts: 5,
  });
  assert.equal(firstAttempt.status, "failed");
  assert.equal(firstAttempt.attempts, 1);
  // Worker 2 reclaims after due time; GET succeeds so zero duplicate POSTs.
  getAvailable = true;
  const beforeGetCalls = getCalls;
  await driver.execute(`UPDATE vertical_accounting_outbox SET next_attempt_at = ? WHERE id = ?`, [
    "2026-02-02T00:00:00.000Z",
    timeoutEntry.id,
  ]);
  const reclaimedTimeout = await claimOutboxBatch(driver, {
    workerId: "worker-2",
    leaseMs: 2_000,
    limit: 10,
    now: new Date("2026-02-02T00:00:02.000Z"),
  });
  const reclaimedEntry = reclaimedTimeout.find((entry) => entry.id === timeoutEntry.id);
  assert.ok(reclaimedEntry);
  assert.equal(reclaimedEntry.attempts, 1);
  const recovered = await processOutboxEntry(driver, reclaimedEntry, adapter, {
    workerId: "worker-2",
    now: new Date("2026-02-02T00:00:02.000Z"),
    maxAttempts: 5,
  });
  assert.equal(recovered.status, "posted");
  assert.equal(recovered.remoteTxId, "remote-tx-timeout");
  assert.equal(postCalls, 1, "ambigous timeout + GET recovery must not repost");
  assert.ok(getCalls > beforeGetCalls);

  // Permanent errors -> dead_letter; replay requires MFA and audits.
  const deadIds = [];
  for (const status of [400, 403, 409, 422]) {
    const entry = await runInExecutionContext(
      driver,
      { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "a", now: new Date("2026-02-03T00:00:00.000Z") },
      (ctx) =>
        enqueueOutboxJournal(ctx, {
          ...baseInput,
          sourceEventId: `dead-evt-${status}`,
          idempotencyKey: `dead-idem-${status}`,
        }),
    );
    await driver.execute(
      `UPDATE vertical_accounting_outbox SET status = 'posted' WHERE status IN ('pending', 'failed', 'sending') AND id <> ?`,
      [entry.id],
    );
    const claimedDead = await claimOutboxBatch(driver, {
      workerId: `dead-worker-${status}`,
      leaseMs: 5_000,
      limit: 10,
      now: new Date("2026-02-03T00:00:00.000Z"),
    });
    const claimed = claimedDead.find((item) => item.id === entry.id);
    assert.ok(claimed);
    const result = await processOutboxEntry(
      driver,
      claimed,
      {
        async postJournal() {
          throw new OutboxHttpError(`permanent ${status}`, status, status === 409 ? "E_CONFLICT" : "E_PERMANENT");
        },
        async getJournalByIdempotencyKey() {
          return null;
        },
      },
      { workerId: `dead-worker-${status}`, now: new Date("2026-02-03T00:00:00.000Z") },
    );
    assert.equal(result.status, "dead_letter");
    deadIds.push(entry.id);
  }
  await assert.rejects(
    () =>
      runInExecutionContext(
        driver,
        { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "admin-1", now: new Date("2026-02-04T00:00:00.000Z") },
        (ctx) => replayDeadLetterEntry(ctx, { entryId: deadIds[0], mfaVerified: false }),
      ),
    expectErrorCode("E_MFA_REQUIRED"),
  );
  const replayed = await runInExecutionContext(
    driver,
    { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "admin-1", now: new Date("2026-02-04T00:00:00.000Z") },
    (ctx) => replayDeadLetterEntry(ctx, { entryId: deadIds[0], mfaVerified: true }),
  );
  assert.equal(replayed.status, "pending");
  assert.equal(replayed.attempts, 0);
  assert.equal(replayed.leaseOwner, null);
  const audit = await driver.query(
    `SELECT event_type FROM audit_events WHERE event_type = 'outbox.dead_letter_replayed'`,
  );
  assert.equal(audit.length, 1);

  // Prune only old posted rows.
  await driver.execute(
    `UPDATE vertical_accounting_outbox SET posted_at = ?, status = 'posted' WHERE id = ?`,
    ["2025-01-01T00:00:00.000Z", timeoutEntry.id],
  );
  const failedRow = await driver.query(`SELECT id FROM vertical_accounting_outbox WHERE status = 'failed' LIMIT 1`);
  if (!failedRow[0]) {
    await driver.execute(
      `UPDATE vertical_accounting_outbox SET status = 'failed', posted_at = '2025-01-01T00:00:00.000Z' WHERE id = ?`,
      [deadIds[1]],
    );
  }
  const deleted = await prunePostedOutbox(driver, { olderThanIso: "2025-06-01T00:00:00.000Z", companyId: seeded.companyId });
  assert.equal(deleted, 1);
  const postedLeft = await driver.query(`SELECT id FROM vertical_accounting_outbox WHERE id = ?`, [timeoutEntry.id]);
  assert.equal(postedLeft.length, 0);
});

test("P0b outbox HttpAccountingAdapter uses bearer auth, timeout abort and 404 GET null", async () => {
  const calls = [];
  const adapter = new HttpAccountingAdapter({
    baseUrl: "http://example.invalid/",
    serviceToken: "sa_sp_key.secretsecretsecret",
    timeoutMs: 50,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/api/v1/service-journals")) {
        return new Response(JSON.stringify({ ok: true, data: { transactionId: "tx-1", payloadSha256: "a".repeat(64) } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (String(url).includes("missing")) {
        return new Response(JSON.stringify({ ok: false, code: "E_NOT_FOUND", error: "missing" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true, data: { transactionId: "tx-2" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const posted = await adapter.postJournal({ companyId: "c" });
  assert.equal(posted.transactionId, "tx-1");
  assert.match(String(calls[0].url), /\/api\/v1\/service-journals$/);
  assert.equal(calls[0].init.headers.authorization, "Bearer sa_sp_key.secretsecretsecret");
  const missing = await adapter.getJournalByIdempotencyKey({
    companyId: "c",
    bookId: "b",
    idempotencyKey: "missing-key",
  });
  assert.equal(missing, null);
  const found = await adapter.getJournalByIdempotencyKey({
    companyId: "c",
    bookId: "b",
    idempotencyKey: "found-key",
  });
  assert.equal(found.transactionId, "tx-2");
});

test("P0b service-principal HTTP auth, strict WORM rollback, human separation, rotation/revocation and closed period", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "service-journal.db");
  const seedDriver = await openDriver({ engine: "sqlite", path: dbPath });
  const seeded = await seedCompany(seedDriver, "sp-co");
  const seedAuth = await createAccountingAuth({ driver: seedDriver });
  const ownerSession = await seedAuth.bootstrapOwner({
    email: "sp-owner@example.test",
    password: "StrongPass1A",
    companyId: "sp-co",
  });
  const ownerId = ownerSession.identity.id;
  assert.equal(await seedAuth.can({ id: ownerId }, "gl:service_post", { companyId: "sp-co" }), false);
  const sp = await seedAuth.createServicePrincipal({
    companyId: "sp-co",
    name: "Sidecar Posting Principal",
    allowedVerticalIds: ["dummy", "sidecarv"],
    actorId: ownerId,
  });
  const spToken = `sa_sp_${sp.keyId}.${sp.secret}`;
  // Second company/book proves cross-company book rejection.
  const other = await initCoreBook(seedDriver, {
    companyId: "other-co",
    legalName: "Other Co",
    bookName: "Other Book",
    baseCurrency: "USD",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  await seedDriver.close();

  let failWorm = false;
  const wormHookCalls = [];
  const wormHashFor = (key) => createHash("sha256").update(`worm:${key}`).digest("hex");
  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    port: 0,
    noOpen: true,
    wormAppendHook: (info) => {
      wormHookCalls.push(info.idempotencyKey);
      if (failWorm) throw new Error("injected strict WORM append failure");
      return { entryHash: wormHashFor(info.idempotencyKey) };
    },
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const ownerClient = makeClient(base);
  assert.equal((await ownerClient.login("sp-owner@example.test", "StrongPass1A")).status, 200);
  const body = canonicalJournal("sp-co", seeded.bookId, {
    verticalId: "sidecarv",
    sourceEventId: "http-evt-1",
    idempotencyKey: "http-idem-1",
    description: "Sidecar posting",
    splits: [
      { accountCode: "1000", direction: "debit", amount: "12.50" },
      { accountCode: "4000", direction: "credit", amount: "12.5" },
    ],
  });

  // Interactive session cookies are rejected; bearer auth works even Flag-OFF.
  const humanAttempt = await ownerClient.request("/api/v1/service-journals", {
    method: "POST",
    body,
  });
  assert.equal(humanAttempt.status, 403, humanAttempt.text);
  assert.equal(humanAttempt.body.code, "E_AUTH_DENIED");

  const serviceRequest = async (method, path, options = {}) =>
    makeClient(base).request(path, {
      method,
      headers: {
        authorization: `Bearer ${options.token ?? spToken}`,
        ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(options.headers ?? {}),
      },
      ...(options.body !== undefined ? { body: options.body, noCsrf: true } : { noCsrf: true }),
    });
  const created = await serviceRequest("POST", "/api/v1/service-journals", { body });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.data.status, "posted");
  assert.equal(created.body.data.replayed, false);
  assert.equal(created.body.data.verticalId, "sidecarv");
  assert.equal(created.body.data.wormEntryHash, wormHashFor("http-idem-1"));
  const replay = await serviceRequest("POST", "/api/v1/service-journals", { body });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.body.data.replayed, true);
  assert.equal(replay.body.data.transactionId, created.body.data.transactionId);
  const conflictKey = await serviceRequest("POST", "/api/v1/service-journals", {
    body: {
      ...body,
      splits: [
        { accountCode: "1000", direction: "debit", amount: "13" },
        { accountCode: "4000", direction: "credit", amount: "13" },
      ],
    },
  });
  assert.equal(conflictKey.status, 409, conflictKey.text);
  assert.equal(conflictKey.body.code, "E_CONFLICT");
  const conflictSource = await serviceRequest("POST", "/api/v1/service-journals", {
    body: { ...body, idempotencyKey: "http-idem-other" },
  });
  assert.equal(conflictSource.status, 409, conflictSource.text);
  assert.equal(conflictSource.body.code, "E_CONFLICT");

  const fetched = await serviceRequest("GET", `/api/v1/service-journals/${encodeURIComponent("http-idem-1")}`);
  assert.equal(fetched.status, 200, fetched.text);
  assert.equal(fetched.body.data.transactionId, created.body.data.transactionId);
  assert.equal(fetched.body.data.wormEntryHash, wormHashFor("http-idem-1"));
  const missing = await serviceRequest("GET", "/api/v1/service-journals/missing-key");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, "E_NOT_FOUND");

  const spoofVertical = await serviceRequest("POST", "/api/v1/service-journals", {
    body: { ...body, verticalId: "otherv", idempotencyKey: "spoof-1", sourceEventId: "spoof-evt-1" },
  });
  assert.equal(spoofVertical.status, 403, spoofVertical.text);
  assert.equal(spoofVertical.body.code, "E_AUTH_DENIED");
  const crossCompanyBook = await serviceRequest("POST", "/api/v1/service-journals", {
    body: {
      ...body,
      bookId: other.bookId,
      idempotencyKey: "cross-book-1",
      sourceEventId: "cross-book-evt-1",
    },
  });
  assert.equal(crossCompanyBook.status, 403, crossCompanyBook.text);
  assert.equal(crossCompanyBook.body.code, "E_AUTH_DENIED");
  const invalidToken = await serviceRequest("POST", "/api/v1/service-journals", {
    token: "sa_sp_unknownkey1234.invalidsecret1234567890",
    body,
  });
  assert.equal(invalidToken.status, 401);
  assert.equal(invalidToken.body.code, "E_SERVICE_AUTH_FAILED");

  const unbalanced = await serviceRequest("POST", "/api/v1/service-journals", {
    body: {
      ...body,
      idempotencyKey: "unbalanced-1",
      sourceEventId: "unbalanced-evt-1",
      splits: [
        { accountCode: "1000", direction: "debit", amount: "10" },
        { accountCode: "4000", direction: "credit", amount: "9" },
      ],
    },
  });
  assert.equal(unbalanced.status, 422, unbalanced.text);
  assert.equal(unbalanced.body.code, "E_UNBALANCED_TX");

  const adminDriver = await openDriver({ engine: "sqlite", path: dbPath });
  await adminDriver.execute(
    `INSERT INTO accounting_periods (id, company_id, book_id, name, start_date, end_date, status, closed_by, closed_at, closing_tx_id, version) VALUES ('closed-1', 'sp-co', ?, 'Closed Period', '2026-03-01', '2026-03-31', 'hard_closed', 'owner', '2026-03-31T00:00:00.000Z', NULL, 1)`,
    [seeded.bookId],
  );
  const closed = await serviceRequest("POST", "/api/v1/service-journals", {
    body: {
      ...body,
      idempotencyKey: "closed-1",
      sourceEventId: "closed-evt-1",
      entryDate: "2026-03-15",
    },
  });
  assert.equal(closed.status, 409, closed.text);
  assert.equal(closed.body.code, "E_PERIOD_CLOSED");

  // Strict WORM append failure rolls back every table atomically.
  const beforeCounts = {
    transactions: await countRows(adminDriver, "transactions", "company_id = ?", ["sp-co"]),
    splits: await countRows(adminDriver, "splits", "company_id = ?", ["sp-co"]),
    metadata: await countRows(adminDriver, "metadata_slots", "company_id = ?", ["sp-co"]),
    postings: await countRows(adminDriver, "service_journal_postings", "company_id = ?", ["sp-co"]),
  };
  failWorm = true;
  const wormFail = await serviceRequest("POST", "/api/v1/service-journals", {
    body: {
      ...body,
      idempotencyKey: "worm-fail-1",
      sourceEventId: "worm-fail-evt-1",
    },
  });
  assert.equal(wormFail.status, 500, wormFail.text);
  failWorm = false;
  assert.equal(await countRows(adminDriver, "transactions", "company_id = ?", ["sp-co"]), beforeCounts.transactions);
  assert.equal(await countRows(adminDriver, "splits", "company_id = ?", ["sp-co"]), beforeCounts.splits);
  assert.equal(await countRows(adminDriver, "metadata_slots", "company_id = ?", ["sp-co"]), beforeCounts.metadata);
  assert.equal(await countRows(adminDriver, "service_journal_postings", "company_id = ?", ["sp-co"]), beforeCounts.postings);
  assert.equal(
    await countRows(adminDriver, "transactions", "company_id = ? AND idempotency_key = ?", ["sp-co", "worm-fail-1"]),
    0,
  );
  assert.ok(wormHookCalls.includes("worm-fail-1"));
  const auditRows = await adminDriver.query(
    `SELECT event_type FROM audit_events WHERE company_id = 'sp-co' AND event_type = 'service_journal.posted'`,
  );
  assert.ok(auditRows.length >= 1);

  // Rotation + revocation invalidate old secrets immediately.
  const rotatingAuth = await createAccountingAuth({ driver: adminDriver });
  const rotated = await rotatingAuth.rotateServicePrincipalSecret({
    id: sp.id,
    companyId: "sp-co",
    actorId: ownerId,
  });
  const oldAfterRotate = await serviceRequest("POST", "/api/v1/service-journals", {
    body: { ...body, idempotencyKey: "rot-old-1", sourceEventId: "rot-old-evt-1" },
  });
  assert.equal(oldAfterRotate.status, 401);
  assert.equal(oldAfterRotate.body.code, "E_SERVICE_AUTH_FAILED");
  const rotatedToken = `sa_sp_${rotated.keyId}.${rotated.secret}`;
  const rotatedPost = await serviceRequest("POST", "/api/v1/service-journals", {
    token: rotatedToken,
    body: { ...body, idempotencyKey: "rot-new-1", sourceEventId: "rot-new-evt-1" },
  });
  assert.equal(rotatedPost.status, 201, rotatedPost.text);
  await rotatingAuth.revokeServicePrincipal({ id: sp.id, companyId: "sp-co", actorId: ownerId });
  const revokedPost = await serviceRequest("GET", `/api/v1/service-journals/${encodeURIComponent("rot-new-1")}`, {
    token: rotatedToken,
  });
  assert.equal(revokedPost.status, 401);
  assert.equal(revokedPost.body.code, "E_SERVICE_AUTH_FAILED");

  // Admin endpoints and assignment-level scope CRUD enforce MFA step-up, audit.
  const ownerNoMfa = makeClient(base);
  assert.equal((await ownerNoMfa.login("sp-owner@example.test", "StrongPass1A")).status, 200);
  const noMfaList = await ownerNoMfa.request("/api/service-principals");
  assert.equal(noMfaList.status, 401, noMfaList.text);
  assert.equal(noMfaList.body.code, "E_MFA_REQUIRED");
  await ownerClient.enableMfa();
  const ownerNoMfaAfterMfa = makeClient(base);
  const preMfaLogin = await ownerNoMfaAfterMfa.login("sp-owner@example.test", "StrongPass1A");
  assert.equal(preMfaLogin.status, 200, preMfaLogin.text);
  const spList = await ownerClient.request("/api/service-principals");
  assert.equal(spList.status, 200, spList.text);
  assert.equal(JSON.stringify(spList.body).includes("secret_hash"), false);
  const spCreated = await ownerClient.request("/api/service-principals", {
    method: "POST",
    body: { name: "UI Managed Principal", allowedVerticalIds: ["dummy"] },
  });
  assert.equal(spCreated.status, 201, spCreated.text);
  assert.match(spCreated.body.data.secret, /^[A-Za-z0-9_-]+$/);
  assert.equal(spCreated.body.data.id, spCreated.body.data.servicePrincipal.id);
  const spRotated = await ownerClient.request(
    `/api/service-principals/${encodeURIComponent(spCreated.body.data.id)}/rotate`,
    { method: "POST", body: {} },
  );
  assert.equal(spRotated.status, 200, spRotated.text);
  const spRevoked = await ownerClient.request(
    `/api/service-principals/${encodeURIComponent(spCreated.body.data.id)}/revoke`,
    { method: "POST", body: {} },
  );
  assert.equal(spRevoked.status, 200, spRevoked.text);

  // Create a portal venue with a vertical role membership and scoped assignment.
  rotatingAuth.registerVerticalPolicy("testv", {
    actions: ["testv:read"],
    roles: [
      {
        id: "testv_portal",
        audience: "portal",
        actions: ["testv:read"],
        unscopedInternal: false,
        sodPairs: [],
        mfaStepUpActions: [],
      },
    ],
    userScopeFields: [{ key: "branch_id", required: true }],
  });
  const portalUser = await rotatingAuth.createUser("scope-target@example.test", "StrongPass1A", "Scope Target");
  await rotatingAuth.setRoles({ companyId: "sp-co", userId: portalUser.id, roles: ["bookkeeper"] });
  const portalMembership = await rotatingAuth.assignRole({
    companyId: "sp-co",
    userId: portalUser.id,
    role: "testv_portal",
    verticalId: "testv",
  });
  const memberships = await rotatingAuth.activeMembershipsForUser(portalUser.id, "sp-co");
  const dummyMembership = memberships.find((entry) => entry.role === "testv_portal");
  assert.ok(dummyMembership);
  const scopesPath = `/api/users/${encodeURIComponent(portalUser.id)}/memberships/${encodeURIComponent(dummyMembership.id)}/scopes`;
  const noMfaScopes = await ownerNoMfaAfterMfa.request(scopesPath);
  assert.equal(noMfaScopes.status, 401, noMfaScopes.text);
  assert.equal(noMfaScopes.body.code, "E_MFA_REQUIRED");
  const scopeAdded = await ownerClient.request(scopesPath, {
    method: "POST",
    body: { scopeKey: "branch_id", scopeValue: "B1" },
  });
  assert.equal(scopeAdded.status, 201, scopeAdded.text);
  assert.equal(scopeAdded.body.data.scope.scopeKey, "branch_id");
  const scopeList = await ownerClient.request(scopesPath);
  assert.equal(scopeList.status, 200, scopeList.text);
  assert.equal(scopeList.body.data.scopes.length, 1);
  const scopeId = scopeList.body.data.scopes[0].id;
  const scopeDeleted = await ownerClient.request(`${scopesPath}/${encodeURIComponent(scopeId)}`, {
    method: "DELETE",
  });
  assert.equal(scopeDeleted.status, 200, scopeDeleted.text);
  await rotatingAuth.revokeRole({
    companyId: "sp-co",
    userId: portalUser.id,
    role: "testv_portal",
    actorId: ownerId,
  });
  const revokedScopeAdd = await ownerClient.request(scopesPath, {
    method: "POST",
    body: { scopeKey: "branch_id", scopeValue: "B2" },
  });
  assert.equal(revokedScopeAdd.status, 409, revokedScopeAdd.text);
  assert.equal(revokedScopeAdd.body.code, "E_CONFLICT");
  const scopesAfterRevoke = await adminDriver.query(
    `SELECT id FROM user_role_scopes WHERE membership_id = ?`,
    [dummyMembership.id],
  );
  assert.equal(scopesAfterRevoke.length, 0);
  const scopeAudits = await adminDriver.query(
    `SELECT event_type FROM audit_events WHERE company_id = 'sp-co' AND event_type IN ('user.scope_added', 'user.scope_removed')`,
  );
  assert.ok(scopeAudits.length >= 2);
  void portalMembership;
  await adminDriver.close();
});

test("P0b reconciliation: 1-to-1 source/outbox/GL/WORM + control account variance detection", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "reconcile.db") });
  t.after(() => driver.close());
  const seeded = await seedCompany(driver, "rec-co");
  const events = [];
  const receipts = [];
  const wormHashFor = (key) => createHash("sha256").update(`worm:${key}`).digest("hex");
  for (const [index, amount] of [[1, "100"], [2, "50"]]) {
    const input = canonicalJournal(seeded.companyId, seeded.bookId, {
      sourceEventId: `rec-evt-${index}`,
      idempotencyKey: `rec-idem-${index}`,
      description: `Event ${index}`,
      splits: [
        { accountCode: "1000", direction: "debit", amount },
        { accountCode: "4000", direction: "credit", amount },
      ],
    });
    const receipt = await runInExecutionContext(
      driver,
      { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "actor", now: new Date("2026-02-01T00:00:00.000Z") },
      (ctx) =>
        postServiceJournalInTransaction(ctx, input, {
          store: seeded.store,
          servicePrincipalId: "sp",
          expectedCompanyId: seeded.companyId,
          expectedBookId: seeded.bookId,
          expectedVerticalId: "dummy",
          wormSchema: false,
          wormAppendHook: () => ({ entryHash: wormHashFor(input.idempotencyKey) }),
        }),
    );
    await runInExecutionContext(
      driver,
      { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "actor", now: new Date("2026-02-01T00:00:00.000Z") },
      (ctx) => enqueueOutboxJournal(ctx, input),
    );
    await driver.execute(
      `UPDATE vertical_accounting_outbox SET status = 'posted', posted_at = ?, remote_tx_id = ? WHERE idempotency_key = ?`,
      ["2026-02-01T00:00:00.000Z", receipt.transactionId, input.idempotencyKey],
    );
    events.push({
      sourceEventId: input.sourceEventId,
      idempotencyKey: input.idempotencyKey,
      payloadSha256: receipt.payloadSha256,
    });
    receipts.push({
      sourceEventId: input.sourceEventId,
      idempotencyKey: input.idempotencyKey,
      wormEntryHash: wormHashFor(input.idempotencyKey),
    });
  }
  const baseReconcile = {
    driver,
    companyId: seeded.companyId,
    bookId: seeded.bookId,
    verticalId: "dummy",
    sourceEvents: events,
    wormReceipts: receipts,
    controlAccounts: [{ accountCode: "1000", expected: "150/1" }],
    store: seeded.store,
  };
  const clean = await reconcileVerticalAccounting(baseReconcile);
  assert.equal(clean.ok, true, JSON.stringify(clean));
  assert.deepEqual(clean.missingInOutbox, []);
  assert.deepEqual(clean.missingInGl, []);
  assert.deepEqual(clean.missingInWorm, []);
  assert.equal(clean.hashMismatches.length, 0);
  assert.equal(clean.deadLetterCount, 0);
  assert.equal(clean.controlAccountVariances.length, 0);

  const mismatched = await reconcileVerticalAccounting({
    ...baseReconcile,
    sourceEvents: [{ ...events[0], payloadSha256: "f".repeat(64) }, events[1]],
  });
  assert.equal(mismatched.ok, false);
  assert.ok(mismatched.hashMismatches.some((entry) => entry.sourceEventId === events[0].sourceEventId));

  const missingWorm = await reconcileVerticalAccounting({
    ...baseReconcile,
    wormReceipts: [receipts[0]],
  });
  assert.equal(missingWorm.ok, false);
  assert.deepEqual(missingWorm.missingInWorm, [events[1].sourceEventId]);

  const variance = await reconcileVerticalAccounting({
    ...baseReconcile,
    controlAccounts: [{ accountCode: "1000", expected: "999/1" }],
  });
  assert.equal(variance.ok, false);
  assert.equal(variance.controlAccountVariances.length, 1);
  assert.deepEqual(variance.controlAccountVariances[0].expected, { num: "999", denom: "1" });

  // Create outbox for a source event without GL posting: missingInGl detected.
  const missingEventInput = canonicalJournal(seeded.companyId, seeded.bookId, {
    sourceEventId: "missing-gl-evt",
    idempotencyKey: "missing-gl-idem",
  });
  const missingOutbox = await runInExecutionContext(
    driver,
    { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "actor", now: new Date("2026-02-02T00:00:00.000Z") },
    (ctx) => enqueueOutboxJournal(ctx, missingEventInput),
  );
  const missingGl = await reconcileVerticalAccounting({
    ...baseReconcile,
    sourceEvents: [
      ...events,
      {
        sourceEventId: missingEventInput.sourceEventId,
        idempotencyKey: missingEventInput.idempotencyKey,
        payloadSha256: missingOutbox.payloadSha256,
      },
    ],
    wormReceipts: receipts,
  });
  assert.equal(missingGl.ok, false);
  assert.deepEqual(missingGl.missingInGl, [missingEventInput.sourceEventId]);

  await driver.execute(`UPDATE vertical_accounting_outbox SET status = 'dead_letter' WHERE id = ?`, [
    missingOutbox.id,
  ]);
  const dead = await reconcileVerticalAccounting({
    ...baseReconcile,
    sourceEvents: events,
    wormReceipts: receipts,
  });
  assert.equal(dead.deadLetterCount, 1);

  const missingOutboxMode = await reconcileVerticalAccounting({
    ...baseReconcile,
    sourceEvents: [
      ...events,
      { sourceEventId: "never-enqueued", idempotencyKey: "never-enqueued-id", payloadSha256: "a".repeat(64) },
    ],
  });
  assert.deepEqual(missingOutboxMode.missingInOutbox, ["never-enqueued"]);
});

test("P0b capability ports: declared-only frozen bindings, no raw driver/auth, undeclared capability denied", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "ports.db") });
  t.after(() => driver.close());
  const seeded = await seedCompany(driver, "ports-co");
  const manifest = validateVerticalManifest({
    compatibility: {
      manifestVersion: 1,
      minHostApiVersion: "1.0.0",
      maxHostApiVersion: "1.9.9",
      requiredCapabilities: ["ledger.read", "audit.append"],
      optionalCapabilities: ["inventory.port"],
    },
    id: "portv",
    packageName: "@example/portv",
    version: "1.0.0",
    commitSha: "abcdef1",
    sourceUrl: "https://example.invalid/portv",
    license: "MIT",
    schemaVersion: 1,
    displayName: "Port Test",
    tablePrefix: "portv_",
    requiredCoreModules: ["auth"],
    tables: [
      {
        name: "portv_items",
        module: "portv",
        description: "Port test table",
        columns: [
          { name: "id", type: "text", primaryKey: true },
          { name: "company_id", type: "text" },
        ],
      },
    ],
    rbac: {
      actions: ["portv:read"],
      roles: [
        {
          id: "portv_reader",
          audience: "internal",
          actions: ["portv:read"],
          unscopedInternal: true,
          sodPairs: [],
          mfaStepUpActions: [],
        },
      ],
      userScopeFields: [],
    },
    routes: { apiPrefix: "/api/v/portv" },
    reports: [],
    coaTemplates: [],
  });
  const ports = createVerticalHostPorts({
    manifest,
    driver,
    store: seeded.store,
    auth: null,
    effectiveModules: { inventory: false, payroll: false, projects: false, selfEmployedTax: false, verticals: {} },
    companyId: seeded.companyId,
    bookId: seeded.bookId,
  });
  assert.equal(Object.isFrozen(ports), true);
  assert.equal(typeof ports.ledgerRead, "object");
  assert.equal(typeof ports.auditAppend, "object");
  assert.equal(ports.inventoryPort, null, "declared optional Flag-OFF port is null");
  assert.equal(ports.ledgerPost, undefined, "undeclared capability is strictly undefined");
  assert.equal(ports.payrollPort, undefined);
  assert.equal(ports.driver, undefined);
  assert.equal(ports.auth, undefined);
  assert.equal(ports.store, undefined);
  assert.equal(typeof requireCapability(ports, "ledger.read"), "object");
  assert.equal(requireCapability(ports, "inventory.port"), null);
  assert.throws(
    () => requireCapability(ports, "ledger.post"),
    expectErrorCode("E_CAPABILITY_DENIED"),
  );
  assert.throws(
    () => requireCapability(ports, "payroll.port"),
    expectErrorCode("E_CAPABILITY_DENIED"),
  );
  const accounts = await ports.ledgerRead.listAccounts();
  assert.ok(accounts.some((account) => account.code === "1000"));
  await assert.rejects(
    () => ports.ledgerRead.listAccounts({ companyId: "other-company" }),
    expectErrorCode("E_AUTH_DENIED"),
  );
  const vaultEnv = process.env.SURE_ACCOUNTING_VAULT_KEY;
  process.env.SURE_ACCOUNTING_VAULT_KEY = randomBytes(32).toString("hex");
  try {
    const vaultManifest = validateVerticalManifest({
      ...manifest,
      compatibility: {
        ...manifest.compatibility,
        requiredCapabilities: ["vault.seal", "documents.render", "trust.assert", "subledger.job"],
      },
    });
    const vaultPorts = createVerticalHostPorts({
      manifest: vaultManifest,
      driver,
      store: seeded.store,
      auth: null,
      effectiveModules: { inventory: false, payroll: false, projects: false, selfEmployedTax: false, verticals: {} },
      companyId: seeded.companyId,
      bookId: seeded.bookId,
    });
    const envelope = vaultPorts.vaultSeal.encrypt("secret-payload");
    assert.match(envelope, /^v2:/);
    assert.equal(envelope.includes("secret-payload"), false);
    assert.equal(vaultPorts.vaultSeal.decrypt(envelope), "secret-payload");
    const trustCheck = await runInExecutionContext(
      driver,
      { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "actor" },
      (ctx) =>
        vaultPorts.trustAssert.assertTrustAccountSegregation(ctx, {
          accountCode: "2000",
          minimumBalance: "0",
        }),
    );
    assert.equal(trustCheck.accountCode, "2000");
    await assert.rejects(
      () =>
        runInExecutionContext(
          driver,
          { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "actor" },
          (ctx) =>
            vaultPorts.trustAssert.assertTrustAccountSegregation(ctx, {
              accountCode: "1000",
              minimumBalance: "0",
            }),
        ),
      expectErrorCode("E_CLI_ARGS"),
    );
  } finally {
    if (vaultEnv === undefined) delete process.env.SURE_ACCOUNTING_VAULT_KEY;
    else process.env.SURE_ACCOUNTING_VAULT_KEY = vaultEnv;
  }
});

test("P0b Mode A dummy HTTP routes: atomic widget+GL post, fault/WORM rollback, portal route scope and disabled module 403", async (t) => {
  if (!HAS_DUMMY) return;
  const dir = tempDir(t);
  const dbPath = join(dir, "mode-a.db");
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  const seeded = await seedCompany(driver, "mode-a-co");
  const registry = await loadVerticalRegistry();
  const dummyManifest = registry.manifests.find((manifest) => manifest.id === "dummy");
  assert.ok(dummyManifest);
  const auth = await createAccountingAuth({ driver });
  auth.registerVerticalPolicy("dummy", dummyManifest.rbac);
  const owner = await auth.register("mode-owner@example.test", "StrongPass1A");
  await auth.setRoles({
    companyId: "mode-a-co",
    userId: owner.identity.id,
    roles: ["company_owner", "dummy_admin"],
    actorId: "seed",
  });
  const portal = await auth.register("mode-portal@example.test", "StrongPass1A");
  const portalMembership = await auth.assignRole({
    companyId: "mode-a-co",
    userId: portal.identity.id,
    role: "dummy_portal",
    verticalId: "dummy",
  });
  await driver.execute(
    `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES ('mode-scope-1', ?, 'mode-a-co', ?, 'dummy', 'branch_id', 'B1', 'seed', '2026-01-01T00:00:00.000Z')`,
    [portalMembership.id, portal.identity.id],
  );
  await driver.execute(`UPDATE companies SET enabled_modules_json = ? WHERE id = 'mode-a-co'`, [
    JSON.stringify({
      inventory: false,
      payroll: false,
      projects: false,
      selfEmployedTax: false,
      verticals: { dummy: true },
    }),
  ]);
  await driver.close();

  let failWorm = false;
  const wormHook = (info) => {
    if (failWorm) throw new Error("injected Mode A WORM failure");
    return { entryHash: createHash("sha256").update(`mode-a:${info.idempotencyKey}`).digest("hex") };
  };
  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    port: 0,
    noOpen: true,
    wormAppendHook: wormHook,
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const ownerClient = makeClient(base);
  assert.equal((await ownerClient.login("mode-owner@example.test", "StrongPass1A")).status, 200);
  const widgetBody = {
    branch_id: "B1",
    label: "Atomic Widget",
    sourceEventId: "mode-evt-1",
    idempotencyKey: "mode-idem-1",
    entryDate: "2026-02-01",
    currency: "USD",
    amount: "25",
    debitAccountCode: "1000",
    creditAccountCode: "4000",
  };
  const created = await ownerClient.request("/api/v/dummy/widgets", { method: "POST", body: widgetBody });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.data.widget.label, "Atomic Widget");
  assert.equal(created.body.data.receipt.status, "posted");
  assert.equal(created.body.data.receipt.replayed, false);
  const checkDriver = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    assert.equal(
      await countRows(checkDriver, "dummy_widgets", "company_id = 'mode-a-co'"),
      1,
    );
    assert.equal(await countRows(checkDriver, "service_journal_postings", "company_id = 'mode-a-co'"), 1);
    const posting = await checkDriver.query(`SELECT service_principal_id, vertical_id FROM service_journal_postings WHERE idempotency_key = 'mode-idem-1'`);
    assert.equal(posting[0].service_principal_id, null);
    assert.equal(String(posting[0].vertical_id), "dummy");

    const before = {
      widgets: await countRows(checkDriver, "dummy_widgets", "company_id = 'mode-a-co'"),
      transactions: await countRows(checkDriver, "transactions", "company_id = 'mode-a-co'"),
      splits: await countRows(checkDriver, "splits", "company_id = 'mode-a-co'"),
      postings: await countRows(checkDriver, "service_journal_postings", "company_id = 'mode-a-co'"),
    };
    const fault = await ownerClient.request("/api/v/dummy/widgets", {
      method: "POST",
      body: {
        ...widgetBody,
        label: "Fault Widget",
        sourceEventId: "mode-fault-evt",
        idempotencyKey: "mode-fault-idem",
        faultAfterPost: true,
      },
    });
    assert.equal(fault.status, 500, fault.text);
    failWorm = true;
    const wormFault = await ownerClient.request("/api/v/dummy/widgets", {
      method: "POST",
      body: {
        ...widgetBody,
        label: "WORM Fault Widget",
        sourceEventId: "mode-worm-fault-evt",
        idempotencyKey: "mode-worm-fault-idem",
      },
    });
    assert.equal(wormFault.status, 500, wormFault.text);
    failWorm = false;
    assert.equal(await countRows(checkDriver, "dummy_widgets", "company_id = 'mode-a-co'"), before.widgets);
    assert.equal(await countRows(checkDriver, "transactions", "company_id = 'mode-a-co'"), before.transactions);
    assert.equal(await countRows(checkDriver, "splits", "company_id = 'mode-a-co'"), before.splits);
    assert.equal(await countRows(checkDriver, "service_journal_postings", "company_id = 'mode-a-co'"), before.postings);
  } finally {
    await checkDriver.close();
  }

  const portalClient = makeClient(base);
  assert.equal((await portalClient.login("mode-portal@example.test", "StrongPass1A")).status, 200);
  const portalRead = await portalClient.request("/api/v/dummy/widgets?branch_id=B1");
  assert.equal(portalRead.status, 200, portalRead.text);
  assert.ok(Array.isArray(portalRead.body.data.widgets));
  const portalWrongScope = await portalClient.request("/api/v/dummy/widgets?branch_id=B2");
  assert.equal(portalWrongScope.status, 403, portalWrongScope.text);
  assert.equal(portalWrongScope.body.code, "E_AUTH_DENIED");
  const portalWrite = await portalClient.request("/api/v/dummy/widgets", {
    method: "POST",
    body: widgetBody,
  });
  assert.equal(portalWrite.status, 403, portalWrite.text);
  assert.equal(portalWrite.body.code, "E_AUTH_DENIED");
  const coreDenied = await portalClient.request("/api/accounts");
  assert.equal(coreDenied.status, 403, coreDenied.text);

  const disableDriver = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    await disableDriver.execute(`UPDATE companies SET enabled_modules_json = ? WHERE id = 'mode-a-co'`, [
      JSON.stringify({
        inventory: false,
        payroll: false,
        projects: false,
        selfEmployedTax: false,
        verticals: { dummy: false },
      }),
    ]);
  } finally {
    await disableDriver.close();
  }
  const disabledRoute = await ownerClient.request("/api/v/dummy/widgets?branch_id=B1");
  assert.equal(disabledRoute.status, 403, disabledRoute.text);
  assert.equal(disabledRoute.body.code, "E_MODULE_DISABLED");
});

test("P0b REV-P0b-001: lease-loss guard, company-scoped dead-letter replay, permanent dead-letter codes, probe attempt count", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "rev001.db") });
  t.after(() => driver.close());
  const seeded = await seedCompany(driver, "rev-a");
  const other = await seedCompany(driver, "rev-b");
  const enqueue = async (company, bookId, suffix, nowDate = new Date("2026-02-01T00:00:00.000Z")) => {
    const input = canonicalJournal(company, bookId, {
      sourceEventId: `rev1-evt-${suffix}`,
      idempotencyKey: `rev1-idem-${suffix}`,
    });
    return runInExecutionContext(
      driver,
      { companyId: company, bookId, actorId: "actor", now: nowDate },
      (ctx) => enqueueOutboxJournal(ctx, input),
    );
  };

  // Worker 1 holds lease 1. Worker 2 reclaims and posts while Worker 1 is in flight.
  const stale = await enqueue(seeded.companyId, seeded.bookId, "stale");
  const claimedStale = (
    await claimOutboxBatch(driver, {
      workerId: "worker-1",
      leaseMs: 1_000,
      limit: 10,
      now: new Date("2026-02-01T00:00:00.000Z"),
    })
  ).find((entry) => entry.id === stale.id);
  assert.ok(claimedStale);
  const staleAdapter = {
    async postJournal() {
      await driver.execute(
        `UPDATE vertical_accounting_outbox SET status = 'posted', remote_tx_id = 'worker-2-tx', posted_at = ?, attempts = 2, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?`,
        ["2026-02-01T00:02:00.000Z", stale.id],
      );
      throw new Error("simulated Worker 1 timeout after lease expiry");
    },
    async getJournalByIdempotencyKey() {
      return null;
    },
  };
  await assert.rejects(
    () =>
      processOutboxEntry(driver, claimedStale, staleAdapter, {
        workerId: "worker-1",
        now: new Date("2026-02-01T00:01:00.000Z"),
      }),
    expectErrorCode("E_CONFLICT"),
  );
  const staleRow = (
    await driver.query(
      `SELECT status, remote_tx_id, lease_owner FROM vertical_accounting_outbox WHERE id = ?`,
      [stale.id],
    )
  )[0];
  assert.equal(String(staleRow.status), "posted");
  assert.equal(String(staleRow.remote_tx_id), "worker-2-tx");
  assert.equal(staleRow.lease_owner, null);

  // Cross-company dead-letter replay is rejected with 404 E_NOT_FOUND.
  const foreign = await enqueue(other.companyId, other.bookId, "foreign");
  await driver.execute(
    `UPDATE vertical_accounting_outbox SET status = 'dead_letter', last_error_code = 'E_CONFLICT' WHERE id = ?`,
    [foreign.id],
  );
  await assert.rejects(
    () =>
      runInExecutionContext(
        driver,
        { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "admin-a", now: new Date("2026-02-02T00:00:00.000Z") },
        (ctx) => replayDeadLetterEntry(ctx, { entryId: foreign.id, mfaVerified: true }),
      ),
    expectErrorCode("E_NOT_FOUND"),
  );
  const stillDead = (
    await driver.query(`SELECT status FROM vertical_accounting_outbox WHERE id = ?`, [foreign.id])
  )[0];
  assert.equal(String(stillDead.status), "dead_letter");
  const replayedFromOwner = await runInExecutionContext(
    driver,
    { companyId: other.companyId, bookId: other.bookId, actorId: "admin-b", now: new Date("2026-02-02T00:00:00.000Z") },
    (ctx) => replayDeadLetterEntry(ctx, { entryId: foreign.id, mfaVerified: true }),
  );
  assert.equal(replayedFromOwner.status, "pending");

  // Park all non-terminal rows before testing one claimed entry per permanent code.
  await driver.execute(
    `UPDATE vertical_accounting_outbox SET status = 'posted', lease_owner = NULL, lease_expires_at = NULL WHERE status IN ('pending', 'failed', 'sending')`,
  );
  const permanentCodes = [
    "E_ACCOUNT_NOT_FOUND",
    "E_ACCOUNT_ARCHIVED",
    "E_PLACEHOLDER_ACCOUNT",
    "E_UNBALANCED_TX",
    "E_PERIOD_CLOSED",
  ];
  for (const [index, code] of permanentCodes.entries()) {
    const entry = await enqueue(
      seeded.companyId,
      seeded.bookId,
      `perm-${index}`,
      new Date("2026-02-03T00:00:00.000Z"),
    );
    const workerId = `perm-worker-${index}`;
    const claimed = (
      await claimOutboxBatch(driver, {
        workerId,
        leaseMs: 10_000,
        limit: 10,
        now: new Date("2026-02-03T00:00:00.000Z"),
      })
    ).find((item) => item.id === entry.id);
    assert.ok(claimed, `claim target for ${code}`);
    const processed = await processOutboxEntry(
      driver,
      claimed,
      {
        async postJournal() {
          throw new AccountingError(code, `permanent ${code}`);
        },
        async getJournalByIdempotencyKey() {
          return null;
        },
      },
      { workerId, now: new Date("2026-02-03T00:00:00.000Z"), maxAttempts: 10 },
    );
    assert.equal(processed.status, "dead_letter", `${code} must dead-letter immediately`);
    assert.equal(processed.lastErrorCode, code);
    assert.equal(processed.attempts, 1);
  }

  // probeRemote permanent catch must persist attemptNumber, not the stale entry.attempts.
  const probe = await enqueue(
    seeded.companyId,
    seeded.bookId,
    "probe-attempt",
    new Date("2026-02-04T00:00:00.000Z"),
  );
  await driver.execute(
    `UPDATE vertical_accounting_outbox SET status = 'sending', attempts = 1, lease_owner = 'probe-worker', lease_expires_at = '2026-02-04T01:00:00.000Z', updated_at = '2026-02-04T00:00:00.000Z' WHERE id = ?`,
    [probe.id],
  );
  const probeResult = await processOutboxEntry(
    driver,
    { ...probe, attempts: 1 },
    {
      async postJournal() {
        throw new Error("probe should short-circuit before POST");
      },
      async getJournalByIdempotencyKey() {
        throw new AccountingError("E_ACCOUNT_NOT_FOUND", "probe account missing");
      },
    },
    { workerId: "probe-worker", now: new Date("2026-02-04T00:00:00.000Z"), maxAttempts: 10 },
  );
  assert.equal(probeResult.status, "dead_letter");
  assert.equal(probeResult.lastErrorCode, "E_ACCOUNT_NOT_FOUND");
  assert.equal(probeResult.attempts, 2);
});

test("P0b REV-P0b-002: getTrialBalance direct transaction executor binding and exact rational totals", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "rev002.db") });
  t.after(() => driver.close());
  const seeded = await seedCompany(driver, "tbv-co");
  for (const [index, entryDate, amount] of [
    [1, "2026-02-15", "12.50"],
    [2, "2026-03-15", "7.25"],
  ]) {
    const input = canonicalJournal(seeded.companyId, seeded.bookId, {
      sourceEventId: `tbv-evt-${index}`,
      idempotencyKey: `tbv-idem-${index}`,
      entryDate,
      splits: [
        { accountCode: "1000", direction: "debit", amount },
        { accountCode: "4000", direction: "credit", amount },
      ],
    });
    await runInExecutionContext(
      driver,
      { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "actor", now: new Date("2026-02-01T00:00:00.000Z") },
      (ctx) =>
        postServiceJournalInTransaction(ctx, input, {
          store: seeded.store,
          servicePrincipalId: "sp-tb",
          expectedCompanyId: seeded.companyId,
          expectedBookId: seeded.bookId,
          expectedVerticalId: "dummy",
          wormSchema: false,
          wormAppendHook: () => ({
            entryHash: createHash("sha256").update(`tbv-worm-${input.idempotencyKey}`).digest("hex"),
          }),
        }),
    );
  }
  const manifest = validateVerticalManifest({
    compatibility: {
      manifestVersion: 1,
      minHostApiVersion: "1.0.0",
      maxHostApiVersion: "1.9.9",
      requiredCapabilities: ["ledger.read"],
    },
    id: "tbv",
    packageName: "@example/tbv",
    version: "1.0.0",
    commitSha: "abcdef1",
    sourceUrl: "https://example.invalid/tbv",
    license: "MIT",
    schemaVersion: 1,
    displayName: "Trial Balance Test",
    tablePrefix: "tbv_",
    requiredCoreModules: ["auth"],
    tables: [
      {
        name: "tbv_items",
        module: "tbv",
        description: "Trial balance test table",
        columns: [
          { name: "id", type: "text", primaryKey: true },
          { name: "company_id", type: "text" },
        ],
      },
    ],
    rbac: {
      actions: ["tbv:read"],
      roles: [
        {
          id: "tbv_reader",
          audience: "internal",
          actions: ["tbv:read"],
          unscopedInternal: true,
          sodPairs: [],
          mfaStepUpActions: [],
        },
      ],
      userScopeFields: [],
    },
    routes: { apiPrefix: "/api/v/tbv" },
    reports: [],
    coaTemplates: [],
  });
  const rational = (value) => ({ num: String(value.num), denom: String(value.denom) });
  const comparable = (report) => ({
    bookId: report.bookId,
    asOf: report.asOf,
    statuses: [...report.statuses],
    accounts: report.accounts
      .filter((account) => BigInt(account.value.num) !== 0n)
      .map((account) => ({
        accountId: account.accountId,
        code: account.code,
        value: rational(account.value),
        debit: rational(account.debit),
        credit: rational(account.credit),
      })),
    total: rational(report.total),
    totalDebit: rational(report.totalDebit),
    totalCredit: rational(report.totalCredit),
    difference: rational(report.difference),
    balanced: report.balanced,
  });
  const recent = await runInExecutionContext(
    driver,
    { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "actor" },
    (ctx) =>
      createVerticalHostPorts({
        manifest,
        driver,
        store: seeded.store,
        auth: null,
        effectiveModules: { inventory: false, payroll: false, projects: false, selfEmployedTax: false, verticals: {} },
        companyId: seeded.companyId,
        bookId: seeded.bookId,
        actorId: "actor",
        executor: ctx.tx,
      }).ledgerRead.getTrialBalance({ asOf: "2026-02-28" }),
  );
  const expectedRecent = await seeded.store.trialBalanceReport({
    companyId: seeded.companyId,
    bookId: seeded.bookId,
    statuses: ["posted"],
    asOf: "2026-02-28",
  });
  assert.deepEqual(comparable(recent), comparable(expectedRecent));
  assert.deepEqual(recent.total, recent.difference);

  const multiStatus = await runInExecutionContext(
    driver,
    { companyId: seeded.companyId, bookId: seeded.bookId, actorId: "actor" },
    (ctx) =>
      createVerticalHostPorts({
        manifest,
        driver,
        store: seeded.store,
        auth: null,
        effectiveModules: { inventory: false, payroll: false, projects: false, selfEmployedTax: false, verticals: {} },
        companyId: seeded.companyId,
        bookId: seeded.bookId,
        actorId: "actor",
        executor: ctx.tx,
      }).ledgerRead.getTrialBalance({
        asOf: "2026-02-28",
        statuses: ["posted", "draft"],
        currencyId: seeded.currencyId,
      }),
  );
  const expectedMultiStatus = await seeded.store.trialBalanceReport({
    companyId: seeded.companyId,
    bookId: seeded.bookId,
    statuses: ["posted", "draft"],
    asOf: "2026-02-28",
    currencyId: seeded.currencyId,
  });
  assert.deepEqual(comparable(multiStatus), comparable(expectedMultiStatus));
  assert.deepEqual(multiStatus.total, multiStatus.difference);
});

test("P0b UI vertical mount + portalShell support and Flag-OFF zero-byte proof", () => {
  const generatedUi = readFileSync(resolve(REPO_ROOT, "ui", "src", "generated", "vertical-ui.ts"), "utf8");
  const main = readFileSync(resolve(REPO_ROOT, "ui", "src", "main.ts"), "utf8");
  const settings = readFileSync(resolve(REPO_ROOT, "ui", "src", "settings-screen.ts"), "utf8");
  const metafile = JSON.parse(readFileSync(resolve(REPO_ROOT, "ui", "dist", "app.metafile.json"), "utf8"));
  const appBundle = readFileSync(resolve(REPO_ROOT, "ui", "dist", "app.js"), "utf8");
  const inputs = Object.keys(metafile.inputs ?? {}).map((entry) => entry.replaceAll("\\", "/"));
  assert.match(main, /portalOnly/);
  assert.match(main, /portalHomeScreen/);
  assert.match(main, /isVerticalPortalScreen/);
  assert.match(main, /hashchange/);
  assert.match(main, /sa-portal-license-footer/);
  assert.match(main, /hasCopyleft/);
  assert.match(settings, /\/api\/companies\/\$\{[^}]+\}\/modules/);
  assert.match(settings, /verticals: \{ \[vertical\.id\]: next \}/);
  assert.match(settings, /E_MODULE_DEPENDENCY_BLOCKED/);
  assert.match(settings, /\/api\/users\/\$\{[^}]+\}\/memberships/);
  assert.match(settings, /scopes/);
  assert.match(settings, /verticalDemoHost/);
  if (HAS_DUMMY) {
    assert.match(generatedUi, /vertical-modules\/dummy\.ts/);
    assert.ok(inputs.some((input) => input.includes("ui/src/generated/vertical-modules/dummy.ts")));
    assert.match(appBundle, /Dummy Portal/);
    assert.match(appBundle, /Dummy Vertical/);
    assert.match(appBundle, /vertical:dummy:welcome/);
  } else {
    assert.equal(generatedUi.includes("vertical-modules"), false);
    assert.equal(generatedUi.includes("VERTICAL_UI_COMPILED = false"), true);
    const forbidden = /(?:^|\/)(?:ui\/src\/generated\/vertical-modules\/|node_modules\/@example\/dummy-vertical\/)/;
    assert.deepEqual(inputs.filter((input) => forbidden.test(input)), []);
    for (const sentinel of ["Dummy Vertical", "Dummy Portal", "dummy-vertical", "vertical-modules"]) {
      assert.equal(appBundle.includes(sentinel), false, `Flag-OFF app.js leaked ${sentinel}`);
    }
  }
});
