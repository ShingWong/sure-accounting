// SPDX-License-Identifier: MIT
// Stage Q-B HTTP coverage for the QuickBooks import/export routes: RBAC, CSRF,
// authenticated tenant scope, dry-run vs live plan hash, full response counts,
// export content types and read-only guarantees, 16 MiB cap and module flag.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAccountingAuth, initCoreBook, openDriver } from "../dist/index.js";
import { createZipArchive } from "../dist/quickbooks/index.js";
import { startAccountingServer } from "../dist/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const UI_DIR = resolve(here, "..", "..", "..", "ui", "dist");
const FIXTURES = resolve(here, "fixtures", "quickbooks");
const QBO_DIR = join(FIXTURES, "bayou-hardware-qbo-csv");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-qb-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function password() {
  return `Q-${randomBytes(6).toString("hex")}a1`;
}

function qboZipBytes() {
  const files = [
    "chart-of-accounts.csv",
    "customers.csv",
    "vendors.csv",
    "journal.csv",
    "invoices.csv",
    "bills.csv",
    "trial-balance.csv",
  ];
  const entries = files.map((name) => ({ name, data: readFileSync(join(QBO_DIR, name)) }));
  entries.unshift({
    name: "manifest.json",
    data: JSON.stringify({
      schemaVersion: 1,
      compatibilityProfile: "sure_qbo_archive_v1",
      generatedAt: "2026-02-01T00:00:00.000Z",
      files,
    }),
  });
  return createZipArchive(entries);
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
      if (options.csrf !== false && !headers["x-csrf-token"]) {
        headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      }
      if (options.body !== undefined && !headers["content-type"]) {
        headers["content-type"] = "application/json";
      }
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.rawBody !== undefined
        ? { body: options.rawBody }
        : options.body !== undefined
          ? { body: JSON.stringify(options.body) }
          : {}),
    });
    saveCookies(response);
    if (options.binary) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, headers: response.headers, bytes };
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
  return { request, jar };
}

async function setupAuthInstance(dbPath) {
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  await initCoreBook(driver, {
    modules: ["auth", "multi-company", "subledgers"],
    companyId: "company-a",
    legalName: "Company A",
  });
  await initCoreBook(driver, {
    modules: ["multi-company", "subledgers"],
    companyId: "company-b",
    legalName: "Company B",
  });
  const auth = await createAccountingAuth({ driver });
  const ownerAPw = password();
  const ownerBPw = password();
  const bookPw = password();
  const ownerA = await auth.register("qb-owner-a@example.test", ownerAPw);
  const ownerB = await auth.register("qb-owner-b@example.test", ownerBPw);
  const book = await auth.register("qb-book-a@example.test", bookPw);
  await auth.assignRole({ companyId: "company-a", userId: ownerA.identity.id, role: "company_owner" });
  await auth.assignRole({ companyId: "company-b", userId: ownerB.identity.id, role: "company_owner" });
  await auth.assignRole({ companyId: "company-a", userId: book.identity.id, role: "bookkeeper" });
  await driver.close();
  return {
    ownerA: { email: "qb-owner-a@example.test", password: ownerAPw },
    ownerB: { email: "qb-owner-b@example.test", password: ownerBPw },
    book: { email: "qb-book-a@example.test", password: bookPw },
  };
}

async function login(base, user) {
  const c = client(base);
  await c.request("/api/session");
  const response = await c.request("/api/auth/login", {
    method: "POST",
    body: { email: user.email, password: user.password },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return c;
}

function tableCount(dbPath, table) {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Number(raw.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
  } finally {
    raw.close();
  }
}

test("Q3.2: QuickBooks HTTP import/export RBAC, CSRF, plan hash, caps and content types", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "quickbooks-http.db");
  const users = await setupAuthInstance(dbPath);
  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");

  const ownerA = await login(base, users.ownerA);
  const ownerB = await login(base, users.ownerB);
  const book = await login(base, users.book);
  const session = await ownerA.request("/api/session");
  assert.equal(session.status, 200);
  assert.equal(session.body.data.modules.quickbooks, true);
  assert.equal(session.body.data.modules.gnucash, true);

  const zip = qboZipBytes();
  const uploadHeaders = {
    "content-type": "application/octet-stream",
    "x-quickbooks-filename": "bayou.zip",
    "x-quickbooks-format": "auto",
    "x-quickbooks-dry-run": "true",
    "x-quickbooks-source-id": "bayou-http",
    "x-quickbooks-encoding": "utf-8",
    "x-company-id": "company-a",
  };

  // RBAC: bookkeeper cannot import (account:manage + journal:post) or export (report:export).
  const bookImport = await book.request("/api/quickbooks/import", {
    method: "POST",
    headers: uploadHeaders,
    rawBody: zip,
  });
  assert.equal(bookImport.status, 403, JSON.stringify(bookImport.body));
  assert.equal(bookImport.body.code, "E_AUTH_DENIED");
  const bookExport = await book.request("/api/quickbooks/export?format=zip", {
    headers: { "x-company-id": "company-a" },
    binary: true,
  });
  assert.equal(bookExport.status, 403);

  // CSRF is required for raw uploads.
  const noCsrf = await ownerA.request("/api/quickbooks/import", {
    method: "POST",
    csrf: false,
    headers: uploadHeaders,
    rawBody: zip,
  });
  assert.equal(noCsrf.status, 403, JSON.stringify(noCsrf.body));
  assert.equal(noCsrf.body.code, "E_AUTH_DENIED");

  // Authenticated tenant scope: cross-company headers fail closed.
  const crossImport = await ownerB.request("/api/quickbooks/import", {
    method: "POST",
    headers: { ...uploadHeaders, "x-company-id": "company-a" },
    rawBody: zip,
  });
  assert.equal(crossImport.status, 404, JSON.stringify(crossImport.body));
  assert.equal(crossImport.body.code, "E_COMPANY_NOT_FOUND");
  const crossExport = await ownerB.request("/api/quickbooks/export?format=qbo-coa", {
    headers: { "x-company-id": "company-a" },
    binary: true,
  });
  assert.equal(crossExport.status, 404);

  // Air-gapped dry-run returns the full import report without writing rows.
  const auditBaseline = tableCount(dbPath, "audit_events");
  const dry = await ownerA.request("/api/quickbooks/import", {
    method: "POST",
    headers: uploadHeaders,
    rawBody: zip,
  });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.ok, true);
  const dryData = dry.body.data;
  assert.equal(dryData.dryRun, true);
  assert.equal(dryData.format, "qbo-zip");
  assert.equal(dryData.invoicesImported, 2);
  assert.equal(dryData.billsImported, 1);
  assert.equal(dryData.creditNotesImported, 1);
  assert.equal(dryData.invoicePaymentsImported, 2);
  assert.equal(dryData.transactionsCreated, 12);
  assert.equal(typeof dryData.planFingerprint, "string");
  assert.equal(typeof dryData.importBatchId, "string");
  assert.deepEqual(dryData.reconciliation, {
    journalBalance: "PASS",
    trialBalance: "PASS",
    accountsReceivable: "PASS",
    accountsPayable: "PASS",
    sourceCompleteness: "PASS",
  });
  assert.ok(Array.isArray(dryData.trialBalancePreview) && dryData.trialBalancePreview.length > 0);
  assert.ok(Array.isArray(dryData.warnings));
  assert.equal(tableCount(dbPath, "transactions"), 0);
  assert.equal(tableCount(dbPath, "invoices"), 0);
  assert.equal(tableCount(dbPath, "audit_events"), auditBaseline);

  // Live import without matching plan fingerprint fails closed.
  const stale = await ownerA.request("/api/quickbooks/import", {
    method: "POST",
    headers: {
      ...uploadHeaders,
      "x-quickbooks-dry-run": "false",
      "x-quickbooks-plan-hash": "0".repeat(64),
    },
    rawBody: zip,
  });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, "E_CONFLICT");
  assert.equal(tableCount(dbPath, "transactions"), 0);
  assert.equal(tableCount(dbPath, "audit_events"), auditBaseline);

  // Live commit with matching plan hash, source id and encoding headers.
  const live = await ownerA.request("/api/quickbooks/import", {
    method: "POST",
    headers: {
      ...uploadHeaders,
      "x-quickbooks-dry-run": "false",
      "x-quickbooks-plan-hash": dryData.planFingerprint,
    },
    rawBody: zip,
  });
  assert.equal(live.status, 200, JSON.stringify(live.body));
  assert.equal(live.body.data.dryRun, false);
  assert.equal(live.body.data.transactionsCreated, 12);
  assert.equal(live.body.data.invoicesImported, 2);
  assert.equal(live.body.data.billsImported, 1);
  assert.equal(live.body.data.planFingerprint, dryData.planFingerprint);
  assert.equal(typeof live.body.data.importBatchId, "string");
  assert.ok(live.body.data.importBatchId.length > 0);
  assert.equal(tableCount(dbPath, "transactions"), 12);
  assert.equal(tableCount(dbPath, "invoices"), 4);
  assert.equal(tableCount(dbPath, "audit_events"), auditBaseline + 1);

  // Invalid format/encoding headers fail closed.
  const badFormat = await ownerA.request("/api/quickbooks/import", {
    method: "POST",
    headers: { ...uploadHeaders, "x-quickbooks-format": "excel" },
    rawBody: zip,
  });
  assert.equal(badFormat.status, 400, JSON.stringify(badFormat.body));
  assert.equal(badFormat.body.code, "E_CLI_ARGS");
  const badEncoding = await ownerA.request("/api/quickbooks/import", {
    method: "POST",
    headers: { ...uploadHeaders, "x-quickbooks-encoding": "latin-1" },
    rawBody: zip,
  });
  assert.equal(badEncoding.status, 400, JSON.stringify(badEncoding.body));
  assert.equal(badEncoding.body.code, "E_CLI_ARGS");

  // Export is RBAC-gated, read-only and sets transport safety headers/content types.
  const auditBefore = tableCount(dbPath, "audit_events");
  const txBefore = tableCount(dbPath, "transactions");
  const exportIif = await ownerA.request("/api/quickbooks/export?format=iif", {
    headers: { "x-company-id": "company-a" },
  });
  assert.equal(exportIif.status, 200, JSON.stringify(exportIif.body));
  assert.equal(exportIif.headers.get("content-type"), "text/tab-separated-values; charset=utf-8");
  assert.equal(exportIif.headers.get("cache-control"), "no-store");
  assert.equal(exportIif.headers.get("x-content-type-options"), "nosniff");
  assert.equal(exportIif.headers.get("x-sure-export-profile"), "qb_desktop_iif_v1");
  assert.match(exportIif.text, /^!ACCNT\t/);

  const rejectIif = await ownerA.request("/api/quickbooks/export?format=iif&includeNonPosted=true", {
    headers: { "x-company-id": "company-a" },
  });
  assert.equal(rejectIif.status, 400, JSON.stringify(rejectIif.body));
  assert.equal(rejectIif.body.code, "E_CLI_ARGS");

  const exportZip = await ownerA.request("/api/quickbooks/export?format=qbo-zip&asOfDate=2026-01-31", {
    headers: { "x-company-id": "company-a" },
    binary: true,
  });
  assert.equal(exportZip.status, 200);
  assert.equal(exportZip.headers.get("content-type"), "application/zip");
  assert.equal(exportZip.headers.get("cache-control"), "no-store");
  assert.equal(exportZip.headers.get("x-content-type-options"), "nosniff");
  assert.equal(exportZip.headers.get("x-sure-export-profile"), "sure_qbo_archive_v1");
  assert.equal(Buffer.from(exportZip.bytes.subarray(0, 2)).toString("latin1"), "PK");

  const exportCsv = await ownerA.request("/api/quickbooks/export?format=qbo-coa", {
    headers: { "x-company-id": "company-a" },
  });
  assert.equal(exportCsv.status, 200);
  assert.equal(exportCsv.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(exportCsv.headers.get("cache-control"), "no-store");
  assert.equal(exportCsv.headers.get("x-content-type-options"), "nosniff");
  assert.equal(exportCsv.headers.get("x-sure-export-profile"), "qbo_import_csv_v1");
  assert.match(exportCsv.text, /Account/);

  // Exports never write rows.
  assert.equal(tableCount(dbPath, "audit_events"), auditBefore);
  assert.equal(tableCount(dbPath, "transactions"), txBefore);

  // 16 MiB cap is enforced before parsing (17 MiB raw upload rejected).
  const oversized = await ownerA.request("/api/quickbooks/import", {
    method: "POST",
    headers: uploadHeaders,
    rawBody: Buffer.alloc(16 * 1024 * 1024 + 1, 0),
  });
  assert.equal(oversized.status, 422, JSON.stringify(oversized.body));
  assert.equal(oversized.body.code, "E_IMPORT_INVALID");
  assert.match(String(oversized.body.error), /exceeds/);
});
