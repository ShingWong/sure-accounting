// SPDX-License-Identifier: MIT
// RC2 review remediation regressions (REV-ACC-RC2-001/002/004/008/017):
// separation of duties on edited drafts, due-date preservation, archived
// company/contact/account guards, reserved demo identity, demo membership
// privilege caps, concurrency serialization, branding validation and demo
// as-of bounds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountingError,
  createAccountingAuth,
  createAccountingStore,
  createCompany,
  initCoreBook,
  listCompanies,
  openDriver,
} from "../dist/index.js";
import * as sub from "../dist/subledgers.js";
import { clearBrandingLogo, getBranding, setBranding, setBrandingLogo } from "../dist/branding.js";
import {
  EXAMPLE_COMPANY_ID,
  createDemoCompany,
  removeDemoCompany,
  resetDemoCompany,
} from "../dist/demo-company.js";
import { ENGINES, withEngine } from "./engine-helpers.mjs";

const AS_OF = "2026-12-05";
const PASSWORD = ["Test", "Pass", "123"].join("");
const AT = String.fromCharCode(64);
function testEmail(local) {
  return `${local}${AT}example.test`;
}
function credsUrl(user, pass, host = "example.test") {
  return `https://${user}:${pass}${AT}${host}`;
}
const ADMIN_EMAIL = testEmail("admin");
const AUDITOR_EMAIL = testEmail("auditor");
const BOOKKEEPER_EMAIL = testEmail("bookkeeper");
const CUSTOMER_EMAIL = testEmail("customer");
const VENDOR_EMAIL = testEmail("vendor");
const WORM_EMAIL = testEmail("worm");

function codeOf(code) {
  return (error) => error instanceof AccountingError && error.code === code;
}

async function seedSimple(driver) {
  const init = await initCoreBook(driver, {
    modules: ["multi-company", "subledgers", "advanced-gl"],
    companyId: "co-remediation",
    bookName: "Remediation Book",
    baseCurrency: "USD",
  });
  const store = createAccountingStore(driver);
  const usd = await store.getDefaultCommodity(init.companyId);
  const mk = (code, name, accountType) =>
    store.createAccount({ companyId: init.companyId, bookId: init.bookId, code, name, accountType, commodityId: usd.id });
  const bank = await mk("1010", "Bank", "BANK");
  const revenue = await mk("4020", "Revenue", "INCOME");
  const ar = await mk("1120", "AR", "RECEIVABLE");
  const ap = await mk("2110", "AP", "PAYABLE");
  const expense = await mk("5100", "Expense", "EXPENSE");
  const customer = await sub.createCustomer(driver, store, {
    companyId: init.companyId,
    bookId: init.bookId,
    name: "Remediation Customer",
    email: CUSTOMER_EMAIL,
  });
  const vendor = await sub.createVendor(driver, store, {
    companyId: init.companyId,
    bookId: init.bookId,
    name: "Remediation Vendor",
    email: VENDOR_EMAIL,
  });
  return { init, store, usd, bank, revenue, ar, ap, expense, customer, vendor, scope: { companyId: init.companyId, bookId: init.bookId } };
}

test("RC2 remediation: SoD tracks draft editors, dueDate preserved and archived records reject edits (3 engines)", async (t) => {
  for (const engine of ENGINES) {
    await withEngine(engine, t, async (driver) => {
      const ctx = await seedSimple(driver);
      const { store, scope, bank, revenue, customer, vendor, usd, expense, ap, ar } = ctx;
      // Journal update records editor and blocks both creator and editor from approving.
      const draft = await store.createTransaction({
        ...scope,
        currencyId: usd.id,
        postDate: "2026-05-01",
        description: "SoD journal",
        status: "draft",
        createdBy: "alice",
        splits: [
          { accountId: bank.id, valueNum: 10000n, valueDenom: 100n, quantityNum: 10000n, quantityDenom: 100n },
          { accountId: revenue.id, valueNum: -10000n, valueDenom: 100n, quantityNum: -10000n, quantityDenom: 100n },
        ],
      });
      const edited = await store.updateDraft(
        draft.id,
        {
          description: "SoD journal edited",
          expectedVersion: 1,
          actor: "bob",
          splits: [
            { accountId: bank.id, valueNum: 500000n, valueDenom: 100n, quantityNum: 500000n, quantityDenom: 100n },
            { accountId: revenue.id, valueNum: -500000n, valueDenom: 100n, quantityNum: -500000n, quantityDenom: 100n },
          ],
        },
        scope,
      );
      assert.equal(edited.createdBy, "alice");
      assert.equal(edited.lastEditedBy, "bob");
      await assert.rejects(
        () => store.approveTransaction(draft.id, { ...scope, approvedBy: "bob", actorRoles: ["controller"] }),
        codeOf("E_AUTH_DENIED"),
      );
      await assert.rejects(
        () => store.approveTransaction(draft.id, { ...scope, approvedBy: "alice", actorRoles: ["controller"] }),
        codeOf("E_AUTH_DENIED"),
      );
      const approved = await store.approveTransaction(draft.id, { ...scope, approvedBy: "carol", actorRoles: ["controller"] });
      assert.equal(approved.status, "pending_approval");
      await assert.rejects(
        () => store.postTransaction(draft.id, { ...scope, postedBy: "bob", approvedBy: "carol", actorRoles: ["controller"] }),
        codeOf("E_AUTH_DENIED"),
      );
      const posted = await store.postTransaction(draft.id, { ...scope, postedBy: "carol", approvedBy: "carol", actorRoles: ["controller"] });
      assert.equal(posted.status, "posted");

      // Invoice update records editor and blocks editor/creator self-approval; dueDate preserved.
      const createdInvoice = await sub.createInvoice(driver, store, {
        ...scope,
        id: "inv-remediation-1",
        docType: "invoice",
        number: "INV-REM-1",
        contactId: customer.id,
        issueDate: "2026-05-01",
        dueDate: "2026-06-01",
        currencyId: usd.id,
        memo: "Original",
        lines: [{ description: "Service", accountId: revenue.id, quantity: "1", unitPrice: "100.00" }],
        createdBy: "alice",
      });
      const updated = await sub.updateInvoice(driver, store, {
        ...scope,
        id: createdInvoice.invoice.id,
        issueDate: "2026-05-02",
        expectedVersion: 1,
        actor: "bob",
      });
      assert.equal(updated.dueDate, "2026-06-01");
      assert.equal(updated.createdBy, "alice");
      assert.equal(updated.lastEditedBy, "bob");
      await assert.rejects(
        () => sub.updateInvoice(driver, store, { ...scope, id: updated.id, issueDate: "2026-07-02" }),
        codeOf("E_CLI_ARGS"),
      );
      await assert.rejects(
        () => sub.approveInvoice(driver, store, { ...scope, id: updated.id, approvedBy: "bob" }),
        codeOf("E_AUTH_DENIED"),
      );
      await assert.rejects(
        () => sub.approveInvoice(driver, store, { ...scope, id: updated.id, approvedBy: "alice" }),
        codeOf("E_AUTH_DENIED"),
      );
      const approvedInvoice = await sub.approveInvoice(driver, store, { ...scope, id: updated.id, approvedBy: "carol" });
      assert.equal(approvedInvoice.status, "approved");
      await assert.rejects(
        () => sub.postInvoice(driver, store, { ...scope, id: updated.id, postedBy: "bob", actorRoles: ["controller"] }),
        codeOf("E_AUTH_DENIED"),
      );
      const postedInvoice = await sub.postInvoice(driver, store, { ...scope, id: updated.id, postedBy: "carol", actorRoles: ["controller"] });
      assert.equal(postedInvoice.invoice.status, "posted");

      // Bill update also tracks actor and enforces both SoD directions.
      const bill = await sub.createInvoice(driver, store, {
        ...scope,
        id: "bill-remediation-1",
        docType: "bill",
        number: "BILL-REM-1",
        contactId: vendor.id,
        issueDate: "2026-05-01",
        dueDate: "2026-06-01",
        currencyId: usd.id,
        lines: [{ description: "Expense", accountId: expense.id, amount: "50.00" }],
        createdBy: "alice",
      });
      const billUpdated = await sub.updateInvoice(driver, store, { ...scope, id: bill.invoice.id, actor: "bob", memo: "Edited bill" });
      assert.equal(billUpdated.lastEditedBy, "bob");
      await assert.rejects(() => sub.approveInvoice(driver, store, { ...scope, id: bill.invoice.id, approvedBy: "bob" }), codeOf("E_AUTH_DENIED"));
      await sub.approveInvoice(driver, store, { ...scope, id: bill.invoice.id, approvedBy: "carol" });
      await assert.rejects(() => sub.postInvoice(driver, store, { ...scope, id: bill.invoice.id, postedBy: "bob", actorRoles: ["controller"] }), codeOf("E_AUTH_DENIED"));
      await sub.postInvoice(driver, store, { ...scope, id: bill.invoice.id, postedBy: "carol", actorRoles: ["controller"] });
      void ap; void ar;

      // Archived contacts/accounts reject edits.
      const archivedCustomer = await sub.archiveContact(driver, store, "customer", { ...scope, id: customer.id });
      assert.equal(archivedCustomer.status, "archived");
      await assert.rejects(
        () => sub.updateContact(driver, store, "customer", { ...scope, id: customer.id, name: "Nope" }),
        codeOf("E_SUBLEDGER_IMMUTABLE"),
      );
      await store.archiveAccount(bank.id, scope);
      await assert.rejects(
        () => store.updateAccount({ id: bank.id, ...scope, name: "Nope" }),
        codeOf("E_ACCOUNT_ARCHIVED"),
      );

      // Archived company ids must not be resurrected from books.
      const created = await createCompany(driver, { id: "archived-co", slug: "archived-co", legalName: "Archived Co" });
      assert.equal(created.company.id, "archived-co");
      const ph = (i) => (driver.engineName === "postgres" ? `$${i}` : "?");
      await driver.execute(`UPDATE companies SET status = 'archived' WHERE id = ${ph(1)}`, ["archived-co"]);
      const listed = await listCompanies(driver);
      assert.equal(listed.some((entry) => entry.id === "archived-co"), false);
      // Reserved demo identity cannot be created as a production company.
      await assert.rejects(
        () => createCompany(driver, { id: EXAMPLE_COMPANY_ID, slug: EXAMPLE_COMPANY_ID, legalName: "Fake Demo" }),
        codeOf("E_CONFLICT"),
      );
      await assert.rejects(
        () => createCompany(driver, { id: "prod-x", slug: EXAMPLE_COMPANY_ID, legalName: "Fake Demo" }),
        codeOf("E_CONFLICT"),
      );
    });
  }
});

test("RC2 remediation: demo concurrency serialization, membership privilege cap and as-of bounds", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-rc2-remediation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "auth.db");
  const driver = await openDriver({ engine: "sqlite", path });
  try {
    const init = await initCoreBook(driver, {
      modules: ["multi-company", "auth"],
      companyId: "prod-co",
      legalName: "Production Co",
      bookName: "Production Book",
      baseCurrency: "USD",
    });
    const auth = await createAccountingAuth({ driver });
    const admin = await auth.bootstrapOwner({ email: ADMIN_EMAIL, password: PASSWORD, companyId: init.companyId });
    const p = (i) => (driver.engineName === "postgres" ? `$${i}` : "?");
    await driver.execute(`UPDATE users SET is_system_admin = ${driver.engineName === "postgres" ? "TRUE" : "1"} WHERE id = ${p(1)}`, [admin.identity.id]);
    const auditor = await auth.createUser(AUDITOR_EMAIL, PASSWORD, "Auditor");
    await auth.assignRole({ companyId: init.companyId, userId: auditor.id, role: "auditor" });
    const bookkeeper = await auth.createUser(BOOKKEEPER_EMAIL, PASSWORD, "Bookkeeper");
    await auth.assignRole({ companyId: init.companyId, userId: bookkeeper.id, role: "bookkeeper" });
    const store = createAccountingStore(driver);
    await assert.rejects(
      () => createDemoCompany(driver, store, {
        asOf: AS_OF,
        validateReports: false,
        actorId: admin.identity.id,
        actorRoles: ["company_owner"],
      }),
      codeOf("E_AUTH_DENIED"),
    );
    const created = await createDemoCompany(driver, store, {
      asOf: AS_OF,
      validateReports: false,
      actorId: admin.identity.id,
      actorRoles: ["system_admin"],
      assignEmail: AUDITOR_EMAIL,
    });
    assert.equal(created.created, true);
    const auditorMembership = (await auth.membershipsForUser(auditor.id)).find((m) => m.companyId === EXAMPLE_COMPANY_ID);
    assert.deepEqual(auditorMembership?.roles, ["auditor"]);
    const bkMembership = await auth.membershipsForUser(bookkeeper.id);
    assert.equal(bkMembership.some((m) => m.companyId === EXAMPLE_COMPANY_ID), false);
    // Reset with assignEmail bookkeeper grants a capped non-owner role.
    await resetDemoCompany(driver, store, {
      asOf: AS_OF,
      confirm: true,
      validateReports: false,
      actorId: admin.identity.id,
      actorRoles: ["system_admin"],
      assignEmail: BOOKKEEPER_EMAIL,
    });
    const bkAfter = (await auth.membershipsForUser(bookkeeper.id)).find((m) => m.companyId === EXAMPLE_COMPANY_ID);
    assert.ok(bkAfter);
    assert.equal(bkAfter.roles.includes("company_owner"), false);
    assert.deepEqual(bkAfter.roles, ["bookkeeper"]);
    const auditorAfter = (await auth.membershipsForUser(auditor.id)).find((m) => m.companyId === EXAMPLE_COMPANY_ID);
    if (auditorAfter) assert.equal(auditorAfter.roles.includes("company_owner"), false);
    // Current-month demo entries never post after as-of.
    const future = await driver.query(
      `SELECT COUNT(*) AS count FROM transactions WHERE company_id = ${p(1)} AND post_date > ${p(2)}`,
      [EXAMPLE_COMPANY_ID, AS_OF],
    );
    assert.equal(Number(future[0].count), 0);
    // Concurrent demo create/reset is serialized and leaves a consistent seed.
    const demoAdmin = { actorId: admin.identity.id, actorRoles: ["system_admin"] };
    const [second, third] = await Promise.all([
      createDemoCompany(driver, store, { asOf: AS_OF, validateReports: false, ...demoAdmin }),
      createDemoCompany(driver, store, { asOf: AS_OF, validateReports: false, ...demoAdmin }),
    ]);
    assert.equal(second.seeded, true);
    assert.equal(third.seeded, true);
    const [resetA, resetB] = await Promise.all([
      resetDemoCompany(driver, store, { asOf: AS_OF, confirm: true, validateReports: false, ...demoAdmin }),
      resetDemoCompany(driver, store, { asOf: AS_OF, confirm: true, validateReports: false, ...demoAdmin }),
    ]);
    assert.equal(resetA.seeded, true);
    assert.equal(resetB.seeded, true);
    // Removing the demo never touches production rows.
    const prodBefore = await driver.query(`SELECT COUNT(*) AS count FROM companies WHERE id = ${p(1)}`, ["prod-co"]);
    await removeDemoCompany(driver, store, { confirm: true, ...demoAdmin });
    const prodAfter = await driver.query(`SELECT COUNT(*) AS count FROM companies WHERE id = ${p(1)}`, ["prod-co"]);
    assert.equal(Number(prodBefore[0].count), 1);
    assert.equal(Number(prodAfter[0].count), 1);
  } finally {
    await driver.close();
  }
});

test("RC2 remediation: branding URL/address/version validation, empty clearing and logo clear checks", async (t) => {
  await withEngine("sqlite", t, async (driver) => {
    await initCoreBook(driver, {
      modules: ["multi-company", "subledgers"],
      companyId: "brand-co",
      legalName: "Brand Co",
      baseCurrency: "USD",
    });
    await assert.rejects(
      () => setBranding(driver, { companyId: "brand-co", website: credsUrl("user", "pass") }),
      codeOf("E_BRANDING_INVALID"),
    );
    await assert.rejects(
      () => setBranding(driver, { companyId: "brand-co", website: "ftp://example.invalid" }),
      codeOf("E_BRANDING_INVALID"),
    );
    await assert.rejects(
      () => setBranding(driver, { companyId: "brand-co", addressLines: ["ok", 42] }),
      codeOf("E_BRANDING_INVALID"),
    );
    const cleared = await setBranding(driver, { companyId: "brand-co", displayName: "", legalName: null, website: "" });
    assert.equal(cleared.displayName, "Brand Co");
    assert.equal(cleared.website, null);
    await setBrandingLogo(driver, {
      companyId: "brand-co",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#123456"/></svg>',
    });
    await assert.rejects(() => clearBrandingLogo(driver, { companyId: "brand-co", expectedVersion: -1 }), codeOf("E_BRANDING_INVALID"));
    const branded = await getBranding(driver, { companyId: "brand-co" });
    assert.ok(branded.logoSvg);
  });
});


test("RC2 remediation: invoice update WORM event records the authenticated editor actor", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-rc2-worm-actor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "worm.db") });
  try {
    const init = await initCoreBook(driver, {
      modules: ["multi-company", "subledgers", "worm"],
      companyId: "worm-co",
      legalName: "Worm Co",
      baseCurrency: "USD",
      wormEnabled: true,
      wormMode: "outbox",
    });
    const store = createAccountingStore(driver, {
      worm: { simulator: "memory", bucket: "rc2-remediation-bucket", keyDir: join(dir, "keys"), retentionDays: 30 },
    });
    const usd = await store.getDefaultCommodity("worm-co");
    const revenue = await store.createAccount({
      companyId: "worm-co", bookId: init.bookId, code: "4020", name: "Revenue", accountType: "INCOME", commodityId: usd.id,
    });
    const customer = await sub.createCustomer(driver, store, {
      companyId: "worm-co", bookId: init.bookId, name: "Worm Customer", email: WORM_EMAIL,
    });
    const created = await sub.createInvoice(driver, store, {
      companyId: "worm-co",
      bookId: init.bookId,
      id: "inv-worm-actor",
      docType: "invoice",
      number: "INV-WORM-1",
      contactId: customer.id,
      issueDate: "2026-05-01",
      dueDate: "2026-06-01",
      currencyId: usd.id,
      lines: [{ description: "Service", accountId: revenue.id, amount: "10.00" }],
      createdBy: "alice",
    });
    assert.ok(created.invoice.id);
    await sub.updateInvoice(driver, store, {
      companyId: "worm-co",
      bookId: init.bookId,
      id: "inv-worm-actor",
      memo: "Edited by bob",
      actor: "bob",
    });
    const rows = await driver.query(
      "SELECT entry_json FROM worm_archives WHERE company_id = ? AND event_type = ? ORDER BY seq_no",
      ["worm-co", "subledger.invoice.updated"],
    );
    assert.ok(rows.length >= 1, "expected subledger.invoice.updated WORM event");
    const entry = JSON.parse(String(rows[rows.length - 1].entry_json));
    assert.equal(entry.provenance?.actor ?? entry.payload?.actor, "bob");
  } finally {
    await driver.close();
  }
});
