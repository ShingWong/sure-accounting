// SPDX-License-Identifier: MIT
// Phase 4B CLI remediation regressions: GnuCash import authorization and
// period enforcement, secure-cookie serving defaults under --allow-remote /
// --trust-proxy.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountingStore,
  createAccountingAuth,
  initCoreBook,
  openDriver,
} from "@shing.wong/sure-accounting-host-node";
import { exportGnuCashFile } from "@shing.wong/sure-accounting-host-node/gnucash";

if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-p4b-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function password() {
  return `P-${randomBytes(5).toString("hex")}A1`;
}

function runAgent(envelope, env = {}) {
  const result = spawnSync(process.execPath, [bin, "--agent", JSON.stringify(envelope)], {
    encoding: "utf8",
    cwd: root,
    env: { ...process.env, SURE_ACCOUNTING_DATA_DIR: join(tmpdir(), "sure-accounting-no-data"), ...env },
    timeout: 60_000,
  });
  const body = JSON.parse(result.stdout.trim());
  return { result, body };
}

test("REV-ACC-4B-005: CLI gnucash.import requires controller/owner and honours closed periods", async (t) => {
  const dir = tempDir(t);
  const db = join(dir, "gnc.db");
  const driver = await openDriver({ engine: "sqlite", path: db });
  let bookkeeperToken;
  let controllerToken;
  try {
    const init = await initCoreBook(driver, {
      modules: ["auth", "multi-company"],
      companyId: "default",
      legalName: "Default",
      baseCurrency: "USD",
    });
    const store = new AccountingStore(driver);
    const cash = await store.createAccount({
      bookId: init.bookId,
      companyId: init.companyId,
      code: "1010",
      name: "Cash",
      accountType: "BANK",
      commodityId: init.baseCurrencyId,
    });
    const revenue = await store.createAccount({
      bookId: init.bookId,
      companyId: init.companyId,
      code: "4020",
      name: "Revenue",
      accountType: "INCOME",
      commodityId: init.baseCurrencyId,
    });
    const auth = await createAccountingAuth({ driver });
    const bookPw = password();
    const ctrlPw = password();
    const book = await auth.register("cli-book@example.test", bookPw);
    const ctrl = await auth.register("cli-ctrl@example.test", ctrlPw);
    await auth.assignRole({ companyId: "default", userId: book.identity.id, role: "bookkeeper" });
    await auth.assignRole({ companyId: "default", userId: ctrl.identity.id, role: "controller" });
    bookkeeperToken = (await auth.login("cli-book@example.test", bookPw)).token;
    controllerToken = (await auth.login("cli-ctrl@example.test", ctrlPw)).token;

    // Build a real GnuCash XML import file from a source book.
    const sourceDb = join(dir, "source.db");
    const sourceDriver = await openDriver({ engine: "sqlite", path: sourceDb });
    let xmlPath;
    try {
      const sourceInit = await initCoreBook(sourceDriver, {
        modules: ["advanced-gl"],
        companyId: "source",
        baseCurrency: "USD",
      });
      const sourceStore = new AccountingStore(sourceDriver);
      const srcCash = await sourceStore.createAccount({
        bookId: sourceInit.bookId,
        companyId: "source",
        code: "1010",
        name: "Cash",
        accountType: "BANK",
        commodityId: sourceInit.baseCurrencyId,
      });
      const srcRevenue = await sourceStore.createAccount({
        bookId: sourceInit.bookId,
        companyId: "source",
        code: "4020",
        name: "Revenue",
        accountType: "INCOME",
        commodityId: sourceInit.baseCurrencyId,
      });
      await sourceStore.createTransaction({
        companyId: "source",
        bookId: sourceInit.bookId,
        currencyId: sourceInit.baseCurrencyId,
        postDate: "2026-01-15",
        description: "CLI auth import",
        status: "posted",
        splits: [
          { accountId: srcCash.id, valueNum: 500n, valueDenom: 100n },
          { accountId: srcRevenue.id, valueNum: -500n, valueDenom: 100n },
        ],
      });
      xmlPath = join(dir, "import.gnucash");
      await exportGnuCashFile(sourceStore, {
        path: xmlPath,
        format: "xml",
        bookId: sourceInit.bookId,
        companyId: "source",
      });
    } finally {
      await sourceDriver.close();
    }
    assert.ok(readFileSync(xmlPath).length > 100);
    await driver.close();

    const denied = runAgent(
      { command: "gnucash.import", args: { db, file: xmlPath, format: "auto" } },
      { SURE_ACCOUNTING_SESSION_TOKEN: bookkeeperToken },
    );
    assert.equal(denied.result.status, 3, denied.result.stdout + denied.result.stderr);
    assert.equal(denied.body.code, "E_AUTH_DENIED");

    // Soft-closed period: controller may import; hard-closed rejects.
    const setup = await openDriver({ engine: "sqlite", path: db });
    try {
      const store = new AccountingStore(setup);
      const bookRow = await setup.query("SELECT id, company_id FROM books LIMIT 1");
      const period = await store.openPeriod({
        companyId: String(bookRow[0].company_id),
        bookId: String(bookRow[0].id),
        name: "2026-01",
        startDate: "2026-01-01",
        endDate: "2026-01-31",
        actorRoles: ["company_owner"],
      });
      await store.closePeriod({
        companyId: period.companyId,
        bookId: period.bookId,
        periodId: period.id,
        status: "soft_closed",
        actorRoles: ["company_owner"],
      });
    } finally {
      await setup.close();
    }
    const softAllowed = runAgent(
      { command: "gnucash.import", args: { db, file: xmlPath, format: "auto" } },
      { SURE_ACCOUNTING_SESSION_TOKEN: controllerToken },
    );
    assert.equal(softAllowed.result.status, 0, softAllowed.result.stdout + softAllowed.result.stderr);
    assert.ok(softAllowed.body.data.transactionsCreated >= 1);

    // Hard close and try another import file with a new transaction id/date.
    const setup2 = await openDriver({ engine: "sqlite", path: db });
    try {
      const store = new AccountingStore(setup2);
      const periodRows = await store.listPeriods();
      await store.closePeriod({
        companyId: periodRows[0].companyId,
        bookId: periodRows[0].bookId,
        periodId: periodRows[0].id,
        status: "hard_closed",
        actorRoles: ["company_owner"],
      });
    } finally {
      await setup2.close();
    }
    const sourceDb2 = join(dir, "source2.db");
    const sourceDriver2 = await openDriver({ engine: "sqlite", path: sourceDb2 });
    let xmlPath2;
    try {
      const sourceInit = await initCoreBook(sourceDriver2, {
        modules: ["advanced-gl"],
        companyId: "source",
        baseCurrency: "USD",
      });
      const sourceStore = new AccountingStore(sourceDriver2);
      const srcCash = await sourceStore.createAccount({
        bookId: sourceInit.bookId,
        companyId: "source",
        code: "1010",
        name: "Cash",
        accountType: "BANK",
        commodityId: sourceInit.baseCurrencyId,
      });
      const srcRevenue = await sourceStore.createAccount({
        bookId: sourceInit.bookId,
        companyId: "source",
        code: "4020",
        name: "Revenue",
        accountType: "INCOME",
        commodityId: sourceInit.baseCurrencyId,
      });
      await sourceStore.createTransaction({
        id: "tx-cli-hard-closed-00000000000001",
        companyId: "source",
        bookId: sourceInit.bookId,
        currencyId: sourceInit.baseCurrencyId,
        postDate: "2026-01-16",
        description: "CLI hard closed import",
        status: "posted",
        splits: [
          { accountId: srcCash.id, valueNum: 700n, valueDenom: 100n },
          { accountId: srcRevenue.id, valueNum: -700n, valueDenom: 100n },
        ],
      });
      xmlPath2 = join(dir, "import2.gnucash");
      await exportGnuCashFile(sourceStore, {
        path: xmlPath2,
        format: "xml",
        bookId: sourceInit.bookId,
        companyId: "source",
      });
    } finally {
      await sourceDriver2.close();
    }
    const hardDenied = runAgent(
      { command: "gnucash.import", args: { db, file: xmlPath2, format: "auto" } },
      { SURE_ACCOUNTING_SESSION_TOKEN: controllerToken },
    );
    assert.equal(hardDenied.result.status, 1, hardDenied.result.stdout + hardDenied.result.stderr);
    assert.equal(hardDenied.body.code, "E_PERIOD_CLOSED");
  } finally {
    await driver.close().catch(() => undefined);
  }
});

function waitForUiUrl(child, log) {
  return new Promise((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error(`CLI serve did not print a URL:\n${log.text}`)), 15000);
    const onData = (chunk) => {
      log.text += String(chunk);
      const match = /^UI on (http:\/\/\S+)/m.exec(log.text);
      if (match) {
        clearTimeout(timer);
        resolveUrl(match[1].replace(/\/$/, ""));
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`CLI serve exited ${String(code)}:\n${log.text}`));
    });
  });
}

function stopChild(child) {
  return new Promise((done) => {
    if (!child || child.exitCode !== null) return done();
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // gone
      }
      done();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.kill("SIGTERM");
  });
}

test("REV-ACC-4B-016: CLI serve defaults Secure cookies under --allow-remote and TLS trust-proxy", async (t) => {
  const dir = tempDir(t);
  async function startServe(args) {
    const log = { text: "" };
    const env = {
      ...process.env,
      SURE_ACCOUNTING_MFA_KEY: process.env.SURE_ACCOUNTING_MFA_KEY,
      SURE_ACCOUNTING_ADMIN_EMAIL: "cli-secure@example.test",
      SURE_ACCOUNTING_ADMIN_PASSWORD: password(),
    };
    const child = spawn(
      process.execPath,
      [bin, "serve", "--db", join(dir, `serve-${Math.random().toString(16).slice(2)}.db`), "--port", "0", "--no-open", "--auth", ...args],
      { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const url = await waitForUiUrl(child, log);
    return { child, url };
  }

  const remote = await startServe(["--allow-remote"]);
  t.after(() => stopChild(remote.child));
  const remoteResponse = await fetch(`${remote.url}/api/session`, {
    headers: { origin: remote.url },
  });
  assert.equal(remoteResponse.status, 200);
  assert.ok(
    remoteResponse.headers.getSetCookie().some((line) => line.startsWith("sure_accounting_csrf=") && /;\s*Secure/i.test(line)),
  );
  await stopChild(remote.child);

  const proxy = await startServe(["--trust-proxy"]);
  t.after(() => stopChild(proxy.child));
  const proxyOrigin = proxy.url.replace("http://", "https://");
  const proxyResponse = await fetch(`${proxy.url}/api/session`, {
    headers: { origin: proxyOrigin, "x-forwarded-proto": "https" },
  });
  assert.equal(proxyResponse.status, 200);
  assert.ok(
    proxyResponse.headers.getSetCookie().some((line) => line.startsWith("sure_accounting_csrf=") && /;\s*Secure/i.test(line)),
  );
  await stopChild(proxy.child);
});
