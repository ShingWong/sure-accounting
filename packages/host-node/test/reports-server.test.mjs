// SPDX-License-Identifier: MIT
// Phase 6A HTTP report API tests: server-first report metadata/preview/export,
// download headers, tenant/book scoping, RBAC (report:read / worm:verify) and
// WORM-certificate module visibility.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountingStore,
  applyCoaTemplate,
  createAccountingAuth,
  initCoreBook,
  openDriver,
} from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(here, "..", "..", "..", "ui", "dist");
if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-reports-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function client(base) {
  const jar = {};
  function cookie() {
    return Object.entries(jar).map(([key, value]) => `${key}=${value}`).join("; ");
  }
  function saveCookies(response) {
    const raw =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : response.headers.get("set-cookie")
          ? [response.headers.get("set-cookie")]
          : [];
    for (const line of raw) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) jar[pair.slice(0, at)] = pair.slice(at + 1);
    }
  }
  async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = { origin: base, ...(options.headers ?? {}) };
    if (Object.keys(jar).length > 0) headers.cookie = cookie();
    if (method !== "GET") {
      if (options.csrf !== false) headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      if (options.body !== undefined) headers["content-type"] = "application/json";
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    saveCookies(response);
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, headers: response.headers, body, text };
  }
  return { request, jar };
}

async function seedCompany(driver, companyId, amount) {
  const init = await initCoreBook(driver, {
    companyId,
    legalName: `Company ${companyId}`,
    baseCurrency: "USD",
    modules: ["multi-company"],
  });
  const store = new AccountingStore(driver);
  await applyCoaTemplate(store, "us-small-business-gaap", {
    companyId: init.companyId,
    bookId: init.bookId,
  });
  const cash = await store.getAccountByCode(init.bookId, "1010", init.companyId);
  const revenue = await store.getAccountByCode(init.bookId, "4020", init.companyId);
  await store.createTransaction({
    companyId: init.companyId,
    bookId: init.bookId,
    currencyId: init.baseCurrencyId,
    postDate: "2026-01-15",
    status: "posted",
    description: `${companyId} sale`,
    splits: [
      { accountId: cash.id, valueNum: BigInt(amount * 100), valueDenom: 100n },
      { accountId: revenue.id, valueNum: -BigInt(amount * 100), valueDenom: 100n },
    ],
  });
  return init;
}

test("report API: metadata, preview JSON, HTML/CSV/JSON download and module visibility (simple mode)", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "simple.db");
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    const seeded = await seedCompany(driver, "default", 1234);
    assert.equal(seeded.companyId, "default");
  } finally {
    await driver.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const c = client(base);
  await c.request("/api/session");

  const catalog = await c.request("/api/reports");
  assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
  const types = catalog.body.data.reports.map((entry) => entry.type);
  assert.ok(types.includes("trial-balance"));
  assert.ok(types.includes("gl-detail"));
  assert.ok(types.includes("income-statement"));
  assert.ok(types.includes("balance-sheet"));
  assert.ok(types.includes("cash-flow"));
  assert.ok(types.includes("journal-register"));
  assert.ok(!types.includes("worm-certificate"), "WORM certificate must be hidden without the worm module");
  assert.equal(catalog.body.data.defaultCurrency, "USD");

  const preview = await c.request(
    "/api/reports/trial-balance?asOf=2026-12-31&currency=USD&format=json&generatedAt=2026-12-31",
  );
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.ok, true);
  assert.equal(preview.body.data.reportType, "trial-balance");
  assert.equal(preview.body.data.guardStatus, "passed");
  assert.ok(preview.body.data.rows.length > 0);
  assert.equal(typeof preview.body.data.htmlSha256, "string");

  const html = await c.request(
    "/api/reports/balance-sheet?asOf=2026-12-31&currency=USD&format=html&download=1",
  );
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-type") ?? "", /text\/html/);
  assert.match(html.headers.get("content-disposition") ?? "", /^attachment; filename="balance-sheet-/);
  assert.equal(
    html.headers.get("content-security-policy"),
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
  );
  assert.equal(html.headers.get("x-frame-options"), "DENY");
  assert.equal(html.headers.get("referrer-policy"), "no-referrer");
  assert.equal(html.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(html.headers.get("x-content-type-options"), "nosniff");
  assert.equal(html.headers.get("x-sure-report-type"), "balance-sheet");
  assert.ok(html.text.startsWith("<!doctype html>"));
  assert.match(html.text, /@page \{ size:/);
  assert.match(html.text, /Balance Sheet/);
  assert.match(html.text, /1,234\.00/);
  const htmlBody = html.text.slice(html.text.indexOf("<body>"), html.text.indexOf("</body>"));
  assert.ok(!htmlBody.includes("@layer"), "served HTML must not expose raw CSS in the body");

  const csv = await c.request(
    "/api/reports/gl-detail?from=2026-01-01&to=2026-12-31&currency=USD&format=csv&download=1",
  );
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
  assert.match(csv.headers.get("content-disposition") ?? "", /^attachment; filename="gl-detail-/);
  assert.match(csv.text, /^Date,Account,Journal/);
  assert.match(csv.text, /1234\.00/);

  const jsonDownload = await c.request(
    "/api/reports/income-statement?from=2026-01-01&to=2026-12-31&currency=USD&format=json&download=1",
  );
  assert.equal(jsonDownload.status, 200);
  assert.match(jsonDownload.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(jsonDownload.body.guardStatus, "passed");
  assert.equal(jsonDownload.body.totals.periodNetIncome, "1,234.00");

  const unknown = await c.request("/api/reports/not-a-report");
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.code, "E_CLI_ARGS");
  const badFormat = await c.request("/api/reports/trial-balance?format=pdf");
  assert.equal(badFormat.status, 400);
  assert.equal(badFormat.body.code, "E_CLI_ARGS");
  const badGeneratedAt = await c.request(
    "/api/reports/trial-balance?format=json&generatedAt=December%2031,%202026",
  );
  assert.equal(badGeneratedAt.status, 400);
  assert.equal(badGeneratedAt.body.code, "E_CLI_ARGS");
  const longTitle = await c.request(
    `/api/reports/trial-balance?format=json&title=${encodeURIComponent("t".repeat(201))}`,
  );
  assert.equal(longTitle.status, 400);
  assert.equal(longTitle.body.code, "E_CLI_ARGS");
  const tooManyAccounts = await c.request(
    `/api/reports/gl-detail?format=json&accounts=${Array.from({ length: 101 }, () => "1010").join(",")}`,
  );
  assert.equal(tooManyAccounts.status, 400);
  assert.equal(tooManyAccounts.body.code, "E_CLI_ARGS");
  const wormDisabled = await c.request("/api/reports/worm-certificate?format=json");
  assert.equal(wormDisabled.status, 400);
  assert.equal(wormDisabled.body.code, "E_CLI_ARGS");
});

test("report API: RBAC, company/book scoping, auth/multi-company/worm visibility", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "auth.db");
  const password = `Reports-${randomBytes(6).toString("hex")}-A1`;
  const setupDriver = await openDriver({ engine: "sqlite", path: dbPath });
  let companyA;
  let companyB;
  try {
    await initCoreBook(setupDriver, {
      companyId: "company-a",
      legalName: "Company A",
      modules: ["auth", "multi-company", "worm"],
    });
    await initCoreBook(setupDriver, {
      companyId: "company-b",
      legalName: "Company B",
      baseCurrency: "USD",
      modules: ["multi-company"],
    });
    const store = new AccountingStore(setupDriver);
    for (const [companyId, amount] of [
      ["company-a", 500],
      ["company-b", 911],
    ]) {
      const book = await store.getBook(undefined, companyId);
      await applyCoaTemplate(store, "us-small-business-gaap", {
        companyId,
        bookId: book.id,
      });
      const cash = await store.getAccountByCode(book.id, "1010", companyId);
      const revenue = await store.getAccountByCode(book.id, "4020", companyId);
      await store.createTransaction({
        companyId,
        bookId: book.id,
        currencyId: (await store.getDefaultCommodity(companyId)).id,
        postDate: "2026-01-15",
        status: "posted",
        description: `${companyId} sale`,
        splits: [
          { accountId: cash.id, valueNum: BigInt(amount * 100), valueDenom: 100n },
          { accountId: revenue.id, valueNum: -BigInt(amount * 100), valueDenom: 100n },
        ],
      });
    }
    companyA = await store.getBook(undefined, "company-a");
    companyB = await store.getBook(undefined, "company-b");
    const auth = await createAccountingAuth({ driver: setupDriver });
    const createUser = async (email, role, companyId) => {
      const registered = await auth.register(email, password);
      const user = await auth.getUser(registered.identity.id);
      if (companyId) await auth.assignRole({ companyId, userId: user.id, role });
      return user;
    };
    await createUser("controller@example.test", "controller", "company-a");
    await createUser("auditor@example.test", "auditor", "company-a");
    await createUser("agent@example.test", "agent_scoped", "company-a");
  } finally {
    await setupDriver.close();
  }

  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");

  const login = async (email) => {
    const c = client(base);
    await c.request("/api/session");
    const response = await c.request("/api/auth/login", {
      method: "POST",
      body: { email, password },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return c;
  };
  const controller = await login("controller@example.test");
  const auditor = await login("auditor@example.test");
  const agent = await login("agent@example.test");

  const controllerCatalog = await controller.request("/api/reports");
  assert.equal(controllerCatalog.status, 200);
  assert.ok(controllerCatalog.body.data.reports.some((entry) => entry.type === "worm-certificate"));

  const agentCatalog = await agent.request("/api/reports");
  assert.equal(agentCatalog.status, 200);
  assert.ok(!agentCatalog.body.data.reports.some((entry) => entry.type === "worm-certificate"));
  const agentCert = await agent.request("/api/reports/worm-certificate?format=json");
  assert.equal(agentCert.status, 403);
  assert.equal(agentCert.body.code, "E_AUTH_DENIED");

  const auditorPreview = await auditor.request(
    "/api/reports/trial-balance?asOf=2026-12-31&currency=USD&format=json",
  );
  assert.equal(auditorPreview.status, 200, JSON.stringify(auditorPreview.body));
  assert.equal(auditorPreview.body.data.totals.credit, "500.00");

  const controllerCert = await controller.request(
    "/api/reports/worm-certificate?format=json&generatedAt=2026-12-31",
  );
  assert.equal(controllerCert.status, 200, JSON.stringify(controllerCert.body));
  assert.equal(controllerCert.body.data.guardStatus, "passed");

  // Cross-tenant header fails closed before any report query.
  const crossTenant = await auditor.request(
    "/api/reports/trial-balance?asOf=2026-12-31&currency=USD&format=json",
    { headers: { "x-company-id": "company-b" } },
  );
  assert.equal(crossTenant.status, 404);
  assert.equal(crossTenant.body.code, "E_COMPANY_NOT_FOUND");
  const crossBook = await controller.request(
    `/api/reports/trial-balance?asOf=2026-12-31&currency=USD&format=json`,
    { headers: { "x-company-id": "company-a", "x-book-id": companyB.id } },
  );
  assert.equal(crossBook.status, 404);
  assert.equal(crossBook.body.code, "E_COMPANY_NOT_FOUND");
  const ownBookScoped = await controller.request(
    "/api/reports/trial-balance?asOf=2026-12-31&currency=USD&format=json",
    { headers: { "x-company-id": "company-a", "x-book-id": companyA.id } },
  );
  assert.equal(ownBookScoped.status, 200);
  assert.equal(ownBookScoped.body.data.totals.credit, "500.00");

  // REV-ACC-6A-009: query-parameter scope is validated through resolveScope.
  const queryScoped = await controller.request(
    `/api/reports/trial-balance?asOf=2026-12-31&currency=USD&format=json&companyId=company-a&bookId=${encodeURIComponent(companyA.id)}`,
  );
  assert.equal(queryScoped.status, 200, JSON.stringify(queryScoped.body));
  assert.equal(queryScoped.body.data.totals.credit, "500.00");
  const forbiddenCompanyQuery = await controller.request(
    "/api/reports/trial-balance?asOf=2026-12-31&currency=USD&format=json&companyId=company-b",
  );
  assert.equal(forbiddenCompanyQuery.status, 404);
  assert.equal(forbiddenCompanyQuery.body.code, "E_COMPANY_NOT_FOUND");
  const crossBookQuery = await controller.request(
    `/api/reports/trial-balance?asOf=2026-12-31&currency=USD&format=json&companyId=company-a&bookId=${encodeURIComponent(companyB.id)}`,
  );
  assert.equal(crossBookQuery.status, 404);
  assert.equal(crossBookQuery.body.code, "E_COMPANY_NOT_FOUND");
  const conflictingScope = await controller.request(
    "/api/reports/trial-balance?asOf=2026-12-31&currency=USD&format=json&companyId=company-b",
    { headers: { "x-company-id": "company-a" } },
  );
  assert.equal(conflictingScope.status, 400);
  assert.equal(conflictingScope.body.code, "E_CLI_ARGS");

  // REV-ACC-6A-015: defaultCurrency is read live from the database, not the
  // startup-cached company list.
  const live = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    await live.execute("UPDATE companies SET base_currency_code = ? WHERE id = ?", ["EUR", "company-a"]);
  } finally {
    await live.close();
  }
  const liveCatalog = await controller.request("/api/reports");
  assert.equal(liveCatalog.status, 200, JSON.stringify(liveCatalog.body));
  assert.equal(liveCatalog.body.data.defaultCurrency, "EUR");
  const restoreLive = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    await restoreLive.execute("UPDATE companies SET base_currency_code = ? WHERE id = ?", ["USD", "company-a"]);
  } finally {
    await restoreLive.close();
  }
});

test("REV-ACC-6A-009: Company B print-view query scope resolves the active company for a member", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "scope.db");
  const password = `Scope-${randomBytes(6).toString("hex")}-A1`;
  const setupDriver = await openDriver({ engine: "sqlite", path: dbPath });
  let bookB;
  try {
    await initCoreBook(setupDriver, { companyId: "company-a", legalName: "Company A", modules: ["auth", "multi-company"] });
    await initCoreBook(setupDriver, { companyId: "company-b", legalName: "Company B", modules: ["multi-company"] });
    const store = new AccountingStore(setupDriver);
    for (const [companyId, amount] of [["company-a", 500], ["company-b", 911]]) {
      const book = await store.getBook(undefined, companyId);
      await applyCoaTemplate(store, "us-small-business-gaap", { companyId, bookId: book.id });
      const cash = await store.getAccountByCode(book.id, "1010", companyId);
      const revenue = await store.getAccountByCode(book.id, "4020", companyId);
      await store.createTransaction({
        companyId,
        bookId: book.id,
        currencyId: (await store.getDefaultCommodity(companyId)).id,
        postDate: "2026-01-15",
        status: "posted",
        description: `${companyId} sale`,
        splits: [
          { accountId: cash.id, valueNum: BigInt(amount * 100), valueDenom: 100n },
          { accountId: revenue.id, valueNum: -BigInt(amount * 100), valueDenom: 100n },
        ],
      });
      if (companyId === "company-b") bookB = book;
    }
    const auth = await createAccountingAuth({ driver: setupDriver });
    const registered = await auth.register("multi@example.test", password);
    const user = await auth.getUser(registered.identity.id);
    await auth.assignRole({ companyId: "company-a", userId: user.id, role: "auditor" });
    await auth.assignRole({ companyId: "company-b", userId: user.id, role: "auditor" });
  } finally {
    await setupDriver.close();
  }
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const c = client(base);
  await c.request("/api/session");
  const login = await c.request("/api/auth/login", { method: "POST", body: { email: "multi@example.test", password } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const companyB = await c.request(
    `/api/reports/trial-balance?asOf=2026-12-31&currency=USD&format=json&companyId=company-b&bookId=${encodeURIComponent(bookB.id)}`,
  );
  assert.equal(companyB.status, 200, JSON.stringify(companyB.body));
  assert.equal(companyB.body.data.totals.credit, "911.00");
});
