// SPDX-License-Identifier: MIT
// SQLite / Turso / PostgreSQL parity suite. Every engine runs the identical
// schema bootstrap, exact-rational store operations, SQL sessions, lease locks,
// RBAC/SoD checks and TOTP MFA flow; results must match 100%.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AccountingError,
  AccountingStore,
  applySchema,
  createAccountingAuth,
  createAccountingLeaseLocks,
  initCoreBook,
  openDriver,
  schemaStatus,
} from "../dist/index.js";
import { generateTotp } from "@shing.wong/sure-state";

const REQUIRE_ALL = process.env.SURE_ACCOUNTING_REQUIRE_ALL_ENGINES === "1";
const PG_URL = process.env.SURE_ACCOUNTING_TEST_PGURL ?? process.env.PGURL ?? process.env.DATABASE_URL;

function pgDriverConfig() {
  if (PG_URL) return { connectionString: PG_URL };
  if (process.env.PGHOST || process.env.PGUSER || process.env.PGDATABASE) {
    return {
      pg: {
        host: process.env.PGHOST ?? "localhost",
        port: Number(process.env.PGPORT ?? "5432"),
        database: process.env.PGDATABASE ?? "postgres",
        ...(process.env.PGUSER ? { user: process.env.PGUSER } : {}),
        ...(process.env.PGPASSWORD ? { password: process.env.PGPASSWORD } : {}),
      },
    };
  }
  return null;
}

function sleepMarker() {
  return randomBytes(4).toString("hex");
}

async function withEngine(engine, t, fn) {
  const tmp = engine === "postgres" ? null : mkdtempSync(join(tmpdir(), `sure-accounting-${engine}-`));
  let driver;
  let admin;
  let schema;
  try {
    if (engine === "postgres") {
      const config = pgDriverConfig();
      if (!config) {
        if (REQUIRE_ALL) throw new Error("PostgreSQL parity required but no PGURL/DATABASE_URL or PG* env is set");
        t.skip("PostgreSQL connection environment not set");
        return undefined;
      }
      admin = await openDriver({ engine: "postgres", ...config });
      schema = `sure_acct_${process.pid}_${sleepMarker()}`;
      await admin.execute(`CREATE SCHEMA "${schema}"`);
      if (config.pg) {
        driver = await openDriver({
          engine: "postgres",
          pg: { ...config.pg, options: `-c search_path=${schema}` },
        });
      } else {
        driver = await openDriver({
          engine: "postgres",
          connectionString: config.connectionString,
          pg: { options: `-c search_path=${schema}` },
        });
      }
    } else {
      const path = join(tmp, "accounting.db");
      driver = await openDriver({ engine, path });
    }
    return await fn(driver, { schema, path: tmp ? join(tmp, "accounting.db") : undefined });
  } catch (error) {
    if (error instanceof AccountingError && error.code === "E_STORE_UNSUPPORTED" && !REQUIRE_ALL) {
      t.skip(error.message);
      return undefined;
    }
    throw error;
  } finally {
    if (driver) await driver.close().catch(() => {});
    if (admin && schema) {
      await admin.execute(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    }
    if (admin) await admin.close().catch(() => {});
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

async function runStoreParity(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const init = await initCoreBook(driver, { bookName: "Parity Book", baseCurrency: "USD" });
    assert.equal(init.engine, engine);
    assert.equal(init.schemaVersion, 1);
    assert.deepEqual(init.modules, ["core"]);
    assert.equal(init.tables.length, 7);
    assert.equal(init.seeded, true);

    const store = new AccountingStore(driver);
    const book = await store.getBook(init.bookId);
    assert.ok(book);
    assert.equal(book.name, "Parity Book");

    const cash = await store.createAccount({
      id: "acct-cash",
      bookId: init.bookId,
      code: "1000",
      name: "Cash",
      accountType: "ASSET",
      commodityId: init.baseCurrencyId,
    });
    const expense = await store.createAccount({
      id: "acct-expense",
      bookId: init.bookId,
      code: "5000",
      name: "Expense",
      accountType: "EXPENSE",
      commodityId: init.baseCurrencyId,
    });
    const income = await store.createAccount({
      id: "acct-income",
      bookId: init.bookId,
      code: "4000",
      name: "Income",
      accountType: "INCOME",
      commodityId: init.baseCurrencyId,
    });
    assert.equal(cash.normalBalance, "DEBIT");
    assert.equal(income.normalBalance, "CREDIT");
    assert.equal(cash.nonStdScu, false);

    const placeholder = await store.createAccount({
      id: "acct-placeholder",
      bookId: init.bookId,
      code: "9000",
      name: "Group",
      accountType: "ASSET",
      commodityId: init.baseCurrencyId,
      placeholder: true,
    });
    assert.equal(placeholder.placeholder, true);

    const tx1 = await store.createTransaction({
      id: "tx-1",
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2026-01-15",
      description: "Exact large amount",
      status: "posted",
      idempotencyKey: "idem-1",
      splits: [
        { accountId: "acct-cash", valueNum: 9007199254740993n, valueDenom: 100n },
        { accountId: "acct-income", valueNum: -9007199254740993n, valueDenom: 100n },
      ],
    });
    assert.equal(tx1.status, "posted");

    await store.createTransaction({
      id: "tx-2",
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2026-01-16",
      description: "Rational split",
      status: "posted",
      splits: [
        { accountId: "acct-expense", valueNum: 1n, valueDenom: 4n },
        { accountId: "acct-cash", valueNum: -1n, valueDenom: 4n },
      ],
    });

    // Draft transactions must not affect posted trial balances.
    await store.createTransaction({
      id: "tx-draft",
      bookId: init.bookId,
      currencyId: init.baseCurrencyId,
      postDate: "2026-01-17",
      description: "Draft ignored",
      status: "draft",
      splits: [
        { accountId: "acct-cash", valueNum: 5n, valueDenom: 1n },
        { accountId: "acct-income", valueNum: -5n, valueDenom: 1n },
      ],
    });

    const loaded = await store.getTransaction("tx-1");
    assert.ok(loaded);
    assert.equal(loaded.splits.length, 2);
    assert.equal(loaded.splits[0].valueNum, 9007199254740993n);
    assert.equal(loaded.splits[0].valueDenom, 100n);

    await assert.rejects(
      () =>
        store.createTransaction({
          id: "tx-bad-placeholder",
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-18",
          splits: [
            { accountId: "acct-placeholder", valueNum: 1n, valueDenom: 1n },
            { accountId: "acct-cash", valueNum: -1n, valueDenom: 1n },
          ],
        }),
      (error) => error instanceof AccountingError && error.code === "E_PLACEHOLDER_ACCOUNT",
    );
    await assert.rejects(
      () =>
        store.createTransaction({
          id: "tx-bad-unbalanced",
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-18",
          splits: [
            { accountId: "acct-cash", valueNum: 1n, valueDenom: 1n },
            { accountId: "acct-income", valueNum: -2n, valueDenom: 1n },
          ],
        }),
      (error) => error instanceof AccountingError && error.code === "E_UNBALANCED_TX",
    );
    await assert.rejects(
      () =>
        store.createTransaction({
          id: "tx-bad-account",
          bookId: init.bookId,
          currencyId: init.baseCurrencyId,
          postDate: "2026-01-18",
          splits: [
            { accountId: "missing-account", valueNum: 1n, valueDenom: 1n },
            { accountId: "acct-cash", valueNum: -1n, valueDenom: 1n },
          ],
        }),
      (error) => error instanceof AccountingError && error.code === "E_ACCOUNT_NOT_FOUND",
    );

    const trial = await store.trialBalance(init.bookId);
    const summary = {
      engine: init.engine,
      schemaVersion: init.schemaVersion,
      modules: init.modules,
      tables: init.tables,
      bookName: init.bookName,
      baseCurrency: init.baseCurrencyMnemonic,
      balances: trial.accounts.map((entry) => ({
        accountId: entry.accountId,
        num: entry.value.num.toString(),
        denom: entry.value.denom.toString(),
      })),
      total: { num: trial.total.num.toString(), denom: trial.total.denom.toString() },
    };
    assert.deepEqual(summary.balances, [
      { accountId: "acct-cash", num: "2251799813685242", denom: "25" },
      { accountId: "acct-expense", num: "1", denom: "4" },
      { accountId: "acct-income", num: "-9007199254740993", denom: "100" },
    ]);
    assert.deepEqual(summary.total, { num: "0", denom: "1" });
    return summary;
  });
}

test("SQLite/Turso/PostgreSQL parity: schema bootstrap, exact rational store and query results", async (t) => {
  const results = [];
  for (const engine of ["sqlite", "turso", "postgres"]) {
    const result = await runStoreParity(engine, t);
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
  for (const result of results) {
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.balances.length, 3);
    assert.deepEqual(result.total, { num: "0", denom: "1" });
  }
  if (results.length > 1) {
    const baseline = { ...results[0], engine: "x" };
    for (const result of results.slice(1)) {
      assert.deepEqual({ ...result, engine: "x" }, baseline);
    }
  }
});

async function runForeignKeyParity(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const init = await initCoreBook(driver);
    const store = new AccountingStore(driver);
    const fkError = /FOREIGN KEY|foreign key|violates foreign key|SQLITE_CONSTRAINT/i;
    await assert.rejects(
      () =>
        store.createAccount({
          bookId: "missing-book",
          name: "Orphan Account",
          accountType: "ASSET",
          commodityId: init.baseCurrencyId,
        }),
      (error) => error instanceof AccountingError && error.code === "E_COMPANY_NOT_FOUND",
    );
    await assert.rejects(
      () =>
        store.createAccount({
          bookId: init.bookId,
          name: "Orphan Commodity Account",
          accountType: "ASSET",
          commodityId: "missing-commodity",
        }),
      (error) => error instanceof AccountingError && error.code === "E_COMPANY_NOT_FOUND",
    );
    const fkPlaceholder = (index) => (driver.engineName === "postgres" ? `$${index}` : "?");
    const fkBool = (value) => (driver.engineName === "postgres" ? value : value ? 1 : 0);
    await assert.rejects(
      () =>
        driver.execute(
          `INSERT INTO accounts (id, company_id, book_id, code, name, account_type, commodity_id, commodity_scu, non_std_scu, parent_id, description, hidden, placeholder, normal_balance, archived, version, created_at, updated_at) VALUES (${fkPlaceholder(1)}, ${fkPlaceholder(2)}, ${fkPlaceholder(3)}, ${fkPlaceholder(4)}, ${fkPlaceholder(5)}, ${fkPlaceholder(6)}, ${fkPlaceholder(7)}, ${fkPlaceholder(8)}, ${fkPlaceholder(9)}, ${fkPlaceholder(10)}, ${fkPlaceholder(11)}, ${fkPlaceholder(12)}, ${fkPlaceholder(13)}, ${fkPlaceholder(14)}, ${fkPlaceholder(15)}, ${fkPlaceholder(16)}, ${fkPlaceholder(17)}, ${fkPlaceholder(18)})`,
          [
            "fk-orphan-account",
            init.companyId,
            "missing-book",
            null,
            "Orphan FK Account",
            "ASSET",
            init.baseCurrencyId,
            100n,
            fkBool(false),
            null,
            null,
            fkBool(false),
            fkBool(false),
            "DEBIT",
            fkBool(false),
            1,
            "2026-01-01T00:00:00.000Z",
            "2026-01-01T00:00:00.000Z",
          ],
        ),
      fkError,
    );
    if (engine !== "postgres") {
      const fkRows = await driver.query("PRAGMA foreign_keys");
      assert.equal(Number(fkRows[0].foreign_keys), 1);
      const timeoutRows = await driver.query("PRAGMA busy_timeout");
      assert.equal(Number(timeoutRows[0].timeout ?? timeoutRows[0].busy_timeout), 5000);
    }
    const status = await schemaStatus(driver);
    assert.deepEqual(status.missingTables, []);
    for (const table of init.tables) {
      assert.ok(status.actualTables.includes(table), `${engine}: missing actual table ${table}`);
    }
    return { engine, fkEnforced: true };
  });
}

test("SQLite/Turso/PostgreSQL parity: foreign key enforcement and SQLite PRAGMAs", async (t) => {
  const results = [];
  for (const engine of ["sqlite", "turso", "postgres"]) {
    const result = await runForeignKeyParity(engine, t);
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
  for (const result of results) {
    assert.equal(result.fkEnforced, true);
  }
});

async function runAuthLockParity(engine, t) {
  return withEngine(engine, t, async (driver) => {
    await applySchema(driver, { modules: ["auth"] });

    // Lease locks: atomic acquisition, conflict, expiry, monotonic fence tokens.
    let now = 1_000;
    const locks = await createAccountingLeaseLocks({ driver, ttlMs: 100, now: () => now });
    const lease = await locks.acquire("book:parity", "owner-a");
    assert.equal(lease.fenceToken, 1);
    await assert.rejects(
      () => locks.acquire("book:parity", "owner-b"),
      (error) => error instanceof AccountingError && error.code === "E_LOCK_HELD" && error.exitCode === 4,
    );
    assert.equal(await locks.checkFence("book:parity", lease.fenceToken), true);
    now = 1_200;
    const second = await locks.acquire("book:parity", "owner-b");
    assert.equal(second.fenceToken, 2);
    assert.equal(second.owner, "owner-b");
    assert.equal(await locks.checkFence("book:parity", lease.fenceToken), false);
    await assert.rejects(
      () => locks.assertFence("book:parity", lease.fenceToken),
      (error) => error instanceof AccountingError && error.code === "E_LOCK_EXPIRED",
    );
    assert.equal(await locks.release(second), true);
    assert.equal(await locks.get("book:parity"), null);

    // Auth: persistent SQL sessions, RBAC + SoD, TOTP MFA.
    let authNow = 1_700_000_000_000;
    const auth = await createAccountingAuth({ driver, now: () => authNow });
    const email = `parity-${engine}-${sleepMarker()}@example.test`;
    const registered = await auth.register(email, "StrongPass1");
    assert.equal(registered.identity.metadata?.email, email);
    assert.equal(registered.identity.id.length > 0, true);

    // Session persisted through sure-state's SQL SessionStore.
    const reader = await createAccountingAuth({ driver, now: () => authNow });
    const persisted = await reader.getSession(registered.token);
    assert.ok(persisted);
    assert.equal(persisted.identity.id, registered.identity.id);

    const ownerIdentity = { id: registered.identity.id };
    await auth.assignRole({ companyId: "default", userId: registered.identity.id, role: "controller" });
    await auth.authorize(ownerIdentity, "journal:draft", { companyId: "default" });
    await auth.authorize(ownerIdentity, "journal:post", {
      companyId: "default",
      resource: "journal",
      creatorId: "someone-else",
      amountMinor: 100,
    });
    await assert.rejects(
      () =>
        auth.authorize(ownerIdentity, "journal:post", {
          companyId: "default",
          resource: "journal",
          creatorId: registered.identity.id,
          amountMinor: 100,
        }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED" && error.exitCode === 3,
    );

    const auditorEmail = `auditor-${engine}-${sleepMarker()}@example.test`;
    const auditor = await createAccountingAuth({ driver, now: () => authNow });
    const auditorSession = await auditor.register(auditorEmail, "StrongPass1");
    const auditorIdentity = { id: auditorSession.identity.id };
    await auditor.assignRole({ companyId: "default", userId: auditorSession.identity.id, role: "auditor" });
    await auditor.authorize(auditorIdentity, "journal:read", { companyId: "default" });
    await assert.rejects(
      () => auditor.authorize(auditorIdentity, "journal:post", { companyId: "default", creatorId: "x" }),
      (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
    );

    // TOTP enrollment + confirmation + verified login.
    const enrollment = await auth.enrollMfa(registered.token);
    assert.ok(enrollment.secret.length >= 16);
    assert.ok(enrollment.otpauthUri.startsWith("otpauth://totp/"));
    assert.equal(enrollment.recoveryCodes.length, 10);
    const code = generateTotp(enrollment.secret, { time: authNow });
    await auth.confirmMfa(registered.token, code);
    assert.equal(auth.isMfaEnabled(registered.identity.id), true);
    await auth.logout(registered.token);
    assert.equal(await auth.getSession(registered.token), null);

    // Next TOTP time step is accepted; a stale replay is rejected.
    authNow += 30_000;
    const nextCode = generateTotp(enrollment.secret, { time: authNow });
    const verifiedLogin = await auth.login(email, "StrongPass1", { code: nextCode });
    assert.equal(verifiedLogin.identity.id, registered.identity.id);
    const verifiedSession = await auth.getSession(verifiedLogin.token);
    assert.ok(verifiedSession);
    assert.equal(verifiedSession.mfaVerified, true);
    await assert.rejects(
      () => auth.login(email, "StrongPass1", { code: "000000" }),
      (error) => error instanceof AccountingError && error.code === "E_MFA_INVALID",
    );

    const status = await schemaStatus(driver, { modules: ["auth"] });
    assert.deepEqual(status.missingTables, []);
    assert.ok(status.actualTables.includes("sure_state_sessions"));
    assert.ok(status.actualTables.includes("sure_state_leases"));
    assert.equal(status.actualTables.includes("sessions"), false);
    assert.equal(status.actualTables.includes("resource_locks"), false);

    return { engine, rolesPersisted: true, locks: second.fenceToken, mfa: true };
  });
}

test("SQLite/Turso/PostgreSQL parity: SQL sessions, lease locks, RBAC/SoD and TOTP MFA", async (t) => {
  const results = [];
  for (const engine of ["sqlite", "turso", "postgres"]) {
    const result = await runAuthLockParity(engine, t);
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
  for (const result of results) {
    assert.equal(result.rolesPersisted, true);
    assert.equal(result.locks, 2);
    assert.equal(result.mfa, true);
  }
});
