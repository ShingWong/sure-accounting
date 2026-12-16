// SPDX-License-Identifier: MIT
// E2E helper: seed Company B with a small chart of accounts, one posted sale
// and a company membership for the E2E owner (used by the Company B print-view
// and query-scope regression test).

import { dirname, join } from "node:path";
import { openDriver, initCoreBook, createAccountingAuth, AccountingStore } from "../packages/host-node/dist/index.js";

const [dbPath, ownerEmail] = process.argv.slice(2);
if (!dbPath || !ownerEmail) {
  console.error("usage: node e2e/seed_company_b.mjs <dbPath> <ownerEmail>");
  process.exit(2);
}

const driver = await openDriver({ engine: "sqlite", path: dbPath });
const workDir = dirname(dbPath);
const wormOptions = {
  simulator: "fs",
  storeDir: join(workDir, "worm-store"),
  keyDir: join(workDir, "worm-keys"),
  bucket: "e2e-worm-bucket",
  retentionDays: 30,
  defaultMode: "outbox",
};
const store = new AccountingStore(driver, { worm: wormOptions });
try {
  const companyId = "company-b";
  const existing = await driver.query("SELECT id FROM companies WHERE id = ?", [companyId]);
  if (existing.length === 0) {
    await initCoreBook(driver, {
      companyId,
      legalName: "Zeta Company B",
      bookName: "Company B Book",
      baseCurrency: "USD",
      modules: ["multi-company"],
    });
  }
  const book = await store.getBook(undefined, companyId);
  const usd = await store.getDefaultCommodity(companyId);
  let cash = await store.getAccountByCode(book.id, "1010", companyId);
  if (!cash) {
    cash = await store.createAccount({
      companyId,
      bookId: book.id,
      code: "1010",
      name: "B Cash",
      accountType: "BANK",
      commodityId: usd.id,
    });
  }
  let revenue = await store.getAccountByCode(book.id, "4020", companyId);
  if (!revenue) {
    revenue = await store.createAccount({
      companyId,
      bookId: book.id,
      code: "4020",
      name: "B Revenue",
      accountType: "INCOME",
      commodityId: usd.id,
    });
  }
  const existingTx = await driver.query(
    "SELECT id FROM transactions WHERE company_id = ? AND book_id = ? AND description = ?",
    [companyId, book.id, "Company B Sale"],
  );
  if (existingTx.length === 0) {
    await store.createTransaction({
      companyId,
      bookId: book.id,
      currencyId: usd.id,
      postDate: "2026-03-01",
      status: "posted",
      description: "Company B Sale",
      num: "B-1",
      splits: [
        { accountId: cash.id, valueNum: 77777n, valueDenom: 100n },
        { accountId: revenue.id, valueNum: -77777n, valueDenom: 100n },
      ],
    });
  }
  const users = await driver.query("SELECT id FROM users WHERE lower(email) = lower(?)", [ownerEmail]);
  if (users[0]) {
    const auth = await createAccountingAuth({ driver });
    const memberships = await auth.membershipsForUser(String(users[0].id));
    if (!memberships.some((membership) => membership.companyId === companyId)) {
      await auth.assignRole({
        companyId,
        userId: String(users[0].id),
        role: "controller",
      });
    }
  }
  const companies = await driver.query("SELECT id FROM companies WHERE id <> ? ORDER BY created_at LIMIT 1", [companyId]);
  const companyAId = companies[0]?.id ? String(companies[0].id) : "default";
  // Add a posted sale in the primary company after the earlier net-zero
  // reversal scenarios so the mobile comparative Trial Balance is populated
  // with real account rows and prior-period columns.
  const bookA = await store.getBook(undefined, companyAId);
  if (bookA) {
    const usdA = await store.getDefaultCommodity(companyAId);
    const cashA = await store.getAccountByCode(bookA.id, "1010", companyAId);
    const revenueA = await store.getAccountByCode(bookA.id, "4020", companyAId);
    const existingMobile = await driver.query(
      "SELECT id FROM transactions WHERE company_id = ? AND book_id = ? AND description = ?",
      [companyAId, bookA.id, "Mobile Comparative Sale"],
    );
    if (cashA && revenueA && existingMobile.length === 0) {
      await store.createTransaction({
        companyId: companyAId,
        bookId: bookA.id,
        currencyId: usdA.id,
        postDate: "2026-12-05",
        status: "posted",
        description: "Mobile Comparative Sale",
        num: "MOB-1",
        splits: [
          { accountId: cashA.id, valueNum: 432100n, valueDenom: 100n },
          { accountId: revenueA.id, valueNum: -432100n, valueDenom: 100n },
        ],
      });
    }
  }
  console.log(JSON.stringify({ companyAId, companyBId: companyId, bookBId: book.id }));
} finally {
  await driver.close();
}
