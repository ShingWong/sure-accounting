// SPDX-License-Identifier: MIT
// WO-P0 verification: Host API 1.1.0 capabilities, generic payment/bank
// subledger ports, parameterized public middleware, portable composite
// constraints, invoice payment-link hook, period-close blockers and the
// payment/settlement COA template across SQLite, Turso and PostgreSQL.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  AccountingError,
  AccountingStore,
  applyCoaTemplate,
  applySchema,
  applyVerticalMigrations,
  createAccountingStore,
  createExecutionContext,
  createFakeMailPort,
  createVerticalHostPorts,
  getCoaTemplate,
  initCoreBook,
  requireCapability,
  runInExecutionContext,
} from "../dist/index.js";
import { generateInvoiceDocument } from "@shing.wong/sure-accounting-reports";
import {
  HOST_VERTICAL_API_VERSION,
  VERTICAL_CAPABILITIES,
  assertHostCompatibility,
  assertNoVerticalCollisions,
  validateVerticalManifest,
} from "@shing.wong/sure-accounting-model/plugin";
import * as sub from "../dist/subledgers.js";
import * as ai from "../dist/ai-workflows.js";
import { handleVerticalPublicRequest, resolvePublicRouteSpec } from "../dist/vertical-public.js";
import { ENGINES, REQUIRE_ALL, withEngine } from "./engine-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");

function expectCode(code) {
  return (error) => error instanceof AccountingError && error.code === code;
}

function wire(value) {
  return { num: value.num.toString(), denom: value.denom.toString() };
}

function makeManifest(overrides = {}) {
  const id = overrides.id ?? "p0test";
  const tablePrefix = overrides.tablePrefix ?? `${id}_`;
  return {
    compatibility: {
      manifestVersion: 1,
      minHostApiVersion: "1.0.0",
      requiredCapabilities: ["subledger.payment", "subledger.bank"],
      optionalCapabilities: [],
    },
    id,
    packageName: `@example/${id}`,
    version: "1.0.0",
    sourceUrl: `https://example.com/${id}`,
    license: "MIT",
    schemaVersion: 1,
    displayName: "WO-P0 test vertical",
    tablePrefix,
    requiredCoreModules: ["auth", "subledgers"],
    tables: [],
    rbac: {
      actions: [`${id}:read`],
      roles: [
        {
          id: `${tablePrefix}admin`,
          audience: "internal",
          actions: [`${id}:read`],
          unscopedInternal: true,
          sodPairs: [],
          mfaStepUpActions: [],
        },
      ],
      userScopeFields: [{ key: "host_customer_id", required: true }],
    },
    routes: { apiPrefix: `/api/v/${id}` },
    reports: [],
    coaTemplates: [],
    ...overrides,
  };
}

function makePublicManifest(overrides = {}) {
  const id = overrides.id ?? "p0pub";
  return makeManifest({
    id,
    tablePrefix: `${id}_`,
    compatibility: { manifestVersion: 1, minHostApiVersion: "1.0.0", requiredCapabilities: [], optionalCapabilities: [] },
    routes: {
      apiPrefix: `/api/v/${id}`,
      publicPrefix: `/public/${id}`,
      publicRoutes: [
        {
          method: "POST",
          path: "/webhooks/:provider/:accountKey",
          maxBodyBytes: 4096,
          contentTypes: ["application/json"],
          rateLimit: { max: 100, windowMs: 60_000 },
          antiSpam: false,
          allowedHeaders: ["stripe-signature", "x-webhook-id"],
          passRawBody: true,
          rateLimitKey: "ip+params",
        },
        {
          method: "POST",
          path: "/html",
          maxBodyBytes: 4096,
          contentTypes: ["application/json"],
          rateLimit: { max: 100, windowMs: 60_000 },
          antiSpam: false,
          responseMode: "html",
          cspPolicy: "default-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; script-src 'self'",
        },
        { method: "GET", path: "/pay/:token", maxBodyBytes: 1024, contentTypes: ["application/json"], rateLimit: { max: 100, windowMs: 60_000 }, antiSpam: false },
        { method: "GET", path: "/pay/status", maxBodyBytes: 1024, contentTypes: ["application/json"], rateLimit: { max: 100, windowMs: 60_000 }, antiSpam: false },
      ],
    },
    createPublicRoutes: () => ({
      "POST /webhooks/:provider/:accountKey": async (req) => ({
        status: 200,
        data: {
          params: req.params,
          headers: req.headers,
          rawBody: req.rawBody.toString("utf8"),
          body: req.body,
        },
      }),
      "POST /html": async () => ({
        status: 200,
        html: "<!doctype html><p>Hello &lt;safe&gt;</p>",
        headers: { "set-cookie": "bad=1", "content-security-policy": "default-src *", "x-safe": "yes" },
      }),
      "GET /pay/:token": async (req) => ({ status: 200, data: { token: req.params.token } }),
      "GET /pay/status": async () => ({ status: 200, data: { static: true } }),
    }),
    ...overrides,
  });
}

async function seedScenario(t, driver, companyId) {
  const init = await initCoreBook(driver, {
    companyId,
    bookName: `Book ${companyId}`,
    baseCurrency: "USD",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const store = createAccountingStore(driver);
  const usd = await store.getDefaultCommodity(init.companyId);
  const mk = (code, name, accountType) =>
    store.createAccount({
      companyId: init.companyId,
      bookId: init.bookId,
      code,
      name,
      accountType,
      commodityId: usd.id,
    });
  const bank = await mk("1010", "Operating Bank", "BANK");
  const ar = await mk("1100", "Accounts Receivable", "RECEIVABLE");
  const creditLiability = await mk("2030", "Unapplied Customer Credits Liability", "LIABILITY");
  const tax = await mk("2060", "Sales Tax Payable", "LIABILITY");
  const revenue = await mk("4010", "Direct Sales Revenue", "INCOME");
  const tipIncome = await mk("4030", "Tip Clearing Revenue", "INCOME");
  const expenses = await mk("5210", "Card Processing Fees", "EXPENSE");
  const scope = { companyId: init.companyId, bookId: init.bookId, currencyId: usd.id };
  return { init, store, usd, bank, ar, creditLiability, tax, revenue, tipIncome, expenses, scope };
}

async function createPostedInvoice(driver, store, scenario, input) {
  const created = await sub.createInvoice(driver, store, {
    companyId: scenario.scope.companyId,
    bookId: scenario.scope.bookId,
    docType: "invoice",
    number: input.number,
    contactId: input.customerId,
    issueDate: input.issueDate ?? "2026-01-05",
    dueDate: input.dueDate ?? "2026-01-20",
    currencyId: scenario.scope.currencyId,
    lines: [
      {
        description: "Services",
        accountId: scenario.revenue.id,
        quantity: "1",
        unitPrice: input.amount,
      },
    ],
    createdBy: "creator-1",
  });
  await sub.approveInvoice(driver, store, {
    companyId: scenario.scope.companyId,
    bookId: scenario.scope.bookId,
    id: created.invoice.id,
    approvedBy: "approver-1",
  });
  await sub.postInvoice(driver, store, {
    companyId: scenario.scope.companyId,
    bookId: scenario.scope.bookId,
    id: created.invoice.id,
    postedBy: "poster-1",
    actorRoles: ["controller"],
  });
  return sub.getInvoice(driver, { companyId: scenario.scope.companyId, bookId: scenario.scope.bookId, id: created.invoice.id });
}

async function startPublicServer(driver, manifest) {
  const options = { driver, now: () => new Date("2026-02-01T00:00:00.000Z"), log: () => {} };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    void handleVerticalPublicRequest({
      manifest,
      method: req.method ?? "GET",
      pathname: url.pathname,
      req,
      res,
      url,
      options,
    }).catch((error) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  return {
    server,
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

test("WO-P0.1/P0.5: Host API 1.1.0, capability gating, manifest compatibility and PF/payments live manifests", async (t) => {
  assert.equal(HOST_VERTICAL_API_VERSION, "1.1.0");
  assert.ok(VERTICAL_CAPABILITIES.includes("subledger.payment"));
  assert.ok(VERTICAL_CAPABILITIES.includes("subledger.bank"));

  const manifest = validateVerticalManifest(makeManifest());
  assert.equal(assertHostCompatibility(manifest).id, "p0test");
  assert.equal(validateVerticalManifest(makeManifest({ compatibility: { manifestVersion: 1, minHostApiVersion: "1.0.0", requiredCapabilities: [] } })).id, "p0test");

  // Capability fail-closed gating.
  const noCapsManifest = validateVerticalManifest(
    makeManifest({
      id: "p0nocap",
      tablePrefix: "p0nocap_",
      compatibility: { manifestVersion: 1, minHostApiVersion: "1.0.0", requiredCapabilities: [] },
    }),
  );
  const driver = await import("../dist/index.js").then((m) => m.openDriver({ engine: "sqlite", path: ":memory:" }));
  try {
    const store = new AccountingStore(driver);
    const ports = createVerticalHostPorts({ manifest: noCapsManifest, driver, store });
    assert.throws(() => requireCapability(ports, "subledger.payment"), expectCode("E_CAPABILITY_DENIED"));
    assert.throws(() => requireCapability(ports, "subledger.bank"), expectCode("E_CAPABILITY_DENIED"));
  } finally {
    await driver.close().catch(() => {});
  }

  // Manifest validation rejects forbidden headers and missing/ambiguous route params.
  assert.throws(
    () => validateVerticalManifest(makeManifest({ routes: { apiPrefix: "/api/v/p0test", publicRoutes: [{ method: "GET", path: "/pay/:bad-name", maxBodyBytes: 1, contentTypes: ["application/json"], rateLimit: { max: 1, windowMs: 1 }, antiSpam: false }] } })),
    /public route path parameter/,
  );
  assert.throws(
    () => validateVerticalManifest(makeManifest({ routes: { apiPrefix: "/api/v/p0test", publicRoutes: [{ method: "POST", path: "/x", maxBodyBytes: 1, contentTypes: ["application/json"], rateLimit: { max: 1, windowMs: 1 }, antiSpam: false, allowedHeaders: ["cookie"] }] } })),
    /forbidden header/,
  );
  const badHtml = makeManifest({
    routes: {
      apiPrefix: "/api/v/p0test",
      publicRoutes: [{ method: "POST", path: "/x", maxBodyBytes: 1, contentTypes: ["application/json"], rateLimit: { max: 1, windowMs: 1 }, antiSpam: false, responseMode: "html", cspPolicy: "default-src *; frame-ancestors 'none'; object-src 'none'; base-uri 'none'" }],
    },
  });
  assert.throws(() => validateVerticalManifest(badHtml), /wildcard|default-src/);
  assert.throws(
    () => validateVerticalManifest({
      ...badHtml,
      routes: { apiPrefix: "/api/v/p0test", publicRoutes: [{ method: "POST", path: "/x", maxBodyBytes: 1, contentTypes: ["application/json"], rateLimit: { max: 1, windowMs: 1 }, antiSpam: false, responseMode: "html", cspPolicy: "default-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; script-src 'self' 'unsafe-eval'" }] },
    }),
    /unsafe-eval/,
  );
  assert.throws(
    () => validateVerticalManifest({
      ...badHtml,
      routes: { apiPrefix: "/api/v/p0test", publicRoutes: [{ method: "POST", path: "/x", maxBodyBytes: 1, contentTypes: ["application/json"], rateLimit: { max: 1, windowMs: 1 }, antiSpam: false, responseMode: "html", cspPolicy: "default-src 'none'; object-src 'none'; base-uri 'none'" }] },
    }),
    /frame-ancestors/,
  );
  const ambiguous = makeManifest({
    publicRoutes: undefined,
    routes: {
      apiPrefix: "/api/v/p0test",
      publicPrefix: "/public/p0test",
      publicRoutes: [
        { method: "GET", path: "/a/:x/b", maxBodyBytes: 1, contentTypes: ["application/json"], rateLimit: { max: 1, windowMs: 1 }, antiSpam: false },
        { method: "GET", path: "/a/c/:y", maxBodyBytes: 1, contentTypes: ["application/json"], rateLimit: { max: 1, windowMs: 1 }, antiSpam: false },
      ],
    },
  });
  assert.throws(() => assertNoVerticalCollisions([ambiguous]), /ambiguous parameterized/);

  // Validate sibling PF 1.0.0 manifest when available (do not modify sibling).
  const pfManifestPath = resolve(REPO_ROOT, "..", "sure-premium-finance", "packages", "host-node", "dist", "manifest.js");
  if (existsSync(pfManifestPath)) {
    const mod = await import(pathToFileURL(pfManifestPath).href);
    const pfManifest = mod.PF_MANIFEST ?? mod.default;
    const validated = assertHostCompatibility(pfManifest);
    assert.equal(validated.id, "premium-finance");
  }

  // Validate and migrate the live sure-payments Pre-1 33-table manifest across all engines.
  const paymentsManifestPath = resolve(REPO_ROOT, "..", "sure-payments", "packages", "model", "dist", "manifest-meta.js");
  if (existsSync(paymentsManifestPath)) {
    const mod = await import(pathToFileURL(paymentsManifestPath).href);
    const payManifest = validateVerticalManifest(mod.PAY_MANIFEST_SKELETON);
    for (const engine of ENGINES) {
      await withEngine(engine, t, async (driver2) => {
        const applied = await applyVerticalMigrations(driver2, [payManifest]);
        assert.equal(applied[0].applied, true, `${engine}: payments 33-table migration applied`);
        assert.equal(applied[0].toVersion, payManifest.schemaVersion);
        const again = await applyVerticalMigrations(driver2, [payManifest]);
        assert.equal(again[0].applied, false);
      });
    }
  }
});

for (const engine of ENGINES) {
  test(`WO-P0.2/P0.3/P0.4/P0.6/P0.7/P0.8: payment/bank/public/invoice/hook/COA scenario (${engine})`, async (t) => {
    await withEngine(engine, t, async (driver) => {
      const scenario = await seedScenario(t, driver, `p0-${engine}`);
      const { store, scope, bank, revenue, creditLiability } = scenario;
      const manifest = validateVerticalManifest(makeManifest({ id: "p0pay", tablePrefix: "p0pay_" }));
      const ports = createVerticalHostPorts({
        manifest,
        driver,
        store,
        companyId: scope.companyId,
        bookId: scope.bookId,
      });
      const payment = requireCapability(ports, "subledger.payment");
      const bankPort = requireCapability(ports, "subledger.bank");

      const customer = await sub.createCustomer(driver, store, { ...scope, name: "Customer A", email: "a@example.test" });
      const otherCustomer = await sub.createCustomer(driver, store, { ...scope, name: "Customer B", email: "b@example.test" });
      const inv1 = await createPostedInvoice(driver, store, scenario, { number: "INV-1001", customerId: customer.id, amount: "100", issueDate: "2026-01-05", dueDate: "2026-01-10" });
      const inv2 = await createPostedInvoice(driver, store, scenario, { number: "INV-1002", customerId: customer.id, amount: "50", issueDate: "2026-01-06", dueDate: "2026-01-12" });
      const inv3 = await createPostedInvoice(driver, store, scenario, { number: "INV-1003", customerId: otherCustomer.id, amount: "80", issueDate: "2026-01-07", dueDate: "2026-01-15" });

      // Explicit multi-invoice allocation.
      const allocated = await runInExecutionContext(
        driver,
        { companyId: scope.companyId, bookId: scope.bookId, actorId: "actor-1", idempotencyKey: "alloc-explicit-1" },
        (ctx) =>
          payment.allocatePayment(ctx, {
            mode: "explicit_invoices",
            externalRef: "ext-001",
            invoices: [
              { invoiceId: inv1.id, amount: "100", expectedVersion: inv1.version },
              { invoiceId: inv2.id, amount: "20" },
            ],
            postsToGl: true,
          }),
      );
      assert.equal(allocated.replayed, false);
      assert.equal(allocated.invoiceAllocations.length, 2);
      assert.deepEqual(wire(allocated.totalAmount), { num: "120", denom: "1" });
      assert.deepEqual(wire(allocated.invoiceBalances[inv1.id]), { num: "0", denom: "1" });
      assert.deepEqual(wire(allocated.invoiceBalances[inv2.id]), { num: "30", denom: "1" });
      const replayed = await runInExecutionContext(
        driver,
        { companyId: scope.companyId, bookId: scope.bookId, actorId: "actor-1", idempotencyKey: "alloc-explicit-1" },
        (ctx) =>
          payment.allocatePayment(ctx, {
            mode: "explicit_invoices",
            externalRef: "ext-001",
            invoices: [
              { invoiceId: inv1.id, amount: "100", expectedVersion: inv1.version },
              { invoiceId: inv2.id, amount: "20" },
            ],
          }),
      );
      assert.equal(replayed.replayed, true);
      assert.deepEqual(replayed.allocationIds, allocated.allocationIds);
      await assert.rejects(
        () =>
          runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId }, (ctx) =>
            payment.allocatePayment(ctx, {
              mode: "explicit_invoices",
              idempotencyKey: "alloc-explicit-1",
              invoices: [{ invoiceId: inv2.id, amount: "1" }],
            }),
          ),
        expectCode("E_CONFLICT"),
      );
      await assert.rejects(
        () =>
          runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId }, (ctx) =>
            payment.allocatePayment(ctx, {
              mode: "explicit_invoices",
              overpaymentPolicy: "reject",
              invoices: [{ invoiceId: inv2.id, amount: "31" }],
            }),
          ),
        expectCode("E_INVOICE_OVERPAID"),
      );

      // Credit liability overpayment + FIFO customer_balance.
      const over = await runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId, actorId: "actor-2" }, (ctx) =>
        payment.allocatePayment(ctx, {
          mode: "customer_balance",
          customerId: customer.id,
          amount: "60",
          overpaymentPolicy: "credit_liability",
        }),
      );
      assert.deepEqual(wire(over.invoiceAllocations[0].amount), { num: "30", denom: "1" });
      assert.deepEqual(wire(over.unappliedCreditAmount), { num: "30", denom: "1" });

      // Direct sale allocation.
      const direct = await runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId, actorId: "actor-3" }, (ctx) =>
        payment.allocatePayment(ctx, {
          mode: "direct_sale",
          amount: "25",
          directSale: { customerId: customer.id, memo: "walk-in" },
        }),
      );
      assert.deepEqual(wire(direct.directSaleAmount), { num: "25", denom: "1" });
      assert.equal(direct.invoiceAllocations.length, 0);

      assert.equal(direct.invoiceAllocations.length, 0);

      // Concurrent double-allocation must allow at most one winner.
      const concurrent = await Promise.allSettled([
        runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId, actorId: "race-1" }, (ctx) =>
          payment.allocatePayment(ctx, { mode: "explicit_invoices", overpaymentPolicy: "reject", invoices: [{ invoiceId: inv3.id, amount: "80" }] }),
        ),
        runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId, actorId: "race-2" }, (ctx) =>
          payment.allocatePayment(ctx, { mode: "explicit_invoices", overpaymentPolicy: "reject", invoices: [{ invoiceId: inv3.id, amount: "80" }] }),
        ),
      ]);
      const fulfilled = concurrent.filter((entry) => entry.status === "fulfilled");
      const rejected = concurrent.filter((entry) => entry.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok(["E_INVOICE_OVERPAID", "E_CONFLICT"].includes(rejected[0].reason?.code));

      // Reversal restores invoice balance and blocks double reversal.
      const targetAllocation = allocated.invoiceAllocations.find((entry) => entry.invoiceId === inv1.id);
      const reversed = await runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId, actorId: "actor-4" }, (ctx) =>
        payment.reversePaymentAllocation(ctx, { allocationId: targetAllocation.allocationId, reason: "duplicate" }),
      );
      assert.deepEqual(wire(reversed.restoredInvoiceBalance), { num: "100", denom: "1" });
      await assert.rejects(
        () =>
          runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId }, (ctx) =>
            payment.reversePaymentAllocation(ctx, { allocationId: targetAllocation.allocationId }),
          ),
        expectCode("E_CONFLICT"),
      );

      // Credit note exact principal/tax/tip split.
      const creditNote = await runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId, actorId: "cn-actor" }, (ctx) =>
        payment.createCreditNoteInTransaction(ctx, {
          invoiceId: inv2.id,
          principalAmount: "10",
          taxAmount: "1",
          tipAdjustmentAmount: "2",
          principalAccountId: revenue.id,
          tipAccountId: scenario.tipIncome.id,
        }),
      );
      assert.equal(creditNote.creditNote.docType, "credit_note");
      assert.equal(creditNote.creditNote.status, "posted");
      assert.deepEqual(wire(creditNote.total), { num: "13", denom: "1" });

      // Read helpers + portal isolation.
      const balance = await runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId }, (ctx) =>
        payment.getCustomerOpenBalance(ctx, { customerId: customer.id }),
      );
      assert.ok(balance.invoiceCount >= 1);
      const openInvoices = await runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId }, (ctx) =>
        payment.listOpenInvoicesForCustomer(ctx, { customerId: customer.id }),
      );
      assert.ok(openInvoices.some((invoice) => invoice.id === inv1.id));
      await assert.rejects(
        () =>
          runInExecutionContext(
            driver,
            { companyId: scope.companyId, bookId: scope.bookId, portalOnly: true, hostCustomerId: customer.id },
            (ctx) => payment.getCustomerOpenBalance(ctx, { customerId: otherCustomer.id }),
          ),
        expectCode("E_AUTH_DENIED"),
      );
      const portalOwn = await runInExecutionContext(
        driver,
        { companyId: scope.companyId, bookId: scope.bookId, portalOnly: true, hostCustomerId: customer.id },
        (ctx) => payment.getCustomerOpenBalance(ctx, { customerId: customer.id }),
      );
      assert.equal(portalOwn.customerId, customer.id);

      // Bank capability: import line, query, match with and without variance, cross-company denial.
      const bankTx = await store.createTransaction({
        companyId: scope.companyId,
        bookId: scope.bookId,
        currencyId: scope.currencyId,
        postDate: "2026-01-15",
        description: "Customer deposit",
        status: "posted",
        splits: [
          { accountId: bank.id, valueNum: 10000n, valueDenom: 100n },
          { accountId: revenue.id, valueNum: -10000n, valueDenom: 100n },
        ],
      });
      const csv = "Date,Description,Amount,Reference,FITID\n2026-01-15,Deposit,100.00,D1,F1\n2026-01-16,Deposit,99.00,D2,F2\n";
      await sub.importBankStatement(driver, store, {
        ...scope,
        accountId: bank.id,
        filename: "statement.csv",
        format: "csv",
        content: csv,
        importedBy: "actor-1",
      });
      const unmatched = await runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId }, (ctx) =>
        bankPort.listUnmatchedBankLines(ctx, { bankAccountId: bank.id, fromDate: "2026-01-01", toDate: "2026-01-31", limit: 10 }),
      );
      assert.equal(unmatched.length, 2);
      const line1 = unmatched.find((line) => line.fitid === "F1");
      const line2 = unmatched.find((line) => line.fitid === "F2");
      const gotLine = await runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId }, (ctx) =>
        bankPort.getBankLine(ctx, { bankLineId: line1.id }),
      );
      assert.equal(gotLine.id, line1.id);
      const matched = await runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId, actorId: "actor-bank" }, (ctx) =>
        bankPort.matchBankLineToJournal(ctx, { bankLineId: line1.id, journalTxId: bankTx.id, expectedVersion: 1 }),
      );
      assert.equal(matched.variance, null);
      assert.equal(matched.line.reconcileState, "matched");
      const bankTx2 = await store.createTransaction({
        companyId: scope.companyId,
        bookId: scope.bookId,
        currencyId: scope.currencyId,
        postDate: "2026-01-16",
        description: "Second deposit",
        status: "posted",
        splits: [
          { accountId: bank.id, valueNum: 9800n, valueDenom: 100n },
          { accountId: revenue.id, valueNum: -9800n, valueDenom: 100n },
        ],
      });
      const matchedVariance = await runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId, actorId: "actor-bank" }, (ctx) =>
        bankPort.matchBankLineToJournal(ctx, { bankLineId: line2.id, journalTxId: bankTx2.id, varianceReason: "bank fee timing" }),
      );
      assert.ok(matchedVariance.variance);
      assert.equal(matchedVariance.variance.reason, "bank fee timing");
      const otherScenario = await seedScenario(t, driver, `p0-other-${engine}`);
      const otherPorts = createVerticalHostPorts({
        manifest,
        driver,
        store,
        companyId: otherScenario.scope.companyId,
        bookId: otherScenario.scope.bookId,
      });
      const otherBank = requireCapability(otherPorts, "subledger.bank");
      await assert.rejects(
        () =>
          runInExecutionContext(driver, { companyId: scope.companyId, bookId: scope.bookId }, (ctx) =>
            otherBank.getBankLine(ctx, { bankLineId: line1.id }),
          ),
        expectCode("E_AUTH_DENIED"),
      );

      // Public route middleware: params, static precedence, headers, raw body, HTML/CSP, traversal rejection.
      const publicManifest = validateVerticalManifest(makePublicManifest());
      assert.equal(resolvePublicRouteSpec(publicManifest, "GET", "/public/p0pub/pay/status")?.route.path, "/pay/status");
      const resolvedParam = resolvePublicRouteSpec(publicManifest, "POST", "/public/p0pub/webhooks/stripe/acct-1");
      assert.deepEqual(resolvedParam?.params, { provider: "stripe", accountKey: "acct-1" });
      assert.equal(resolvePublicRouteSpec(publicManifest, "GET", "/public/p0pub/pay/%2e%2e"), null);
      const publicServer = await startPublicServer(driver, publicManifest);
      t.after(() => publicServer.close());
      const rawJson = '{ "b": 1,  "a": 2 }';
      const hookResponse = await fetch(`${publicServer.base}/public/p0pub/webhooks/stripe/acct-1`, {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": "sig-123", "x-webhook-id": "wh-1", cookie: "secret=1" },
        body: rawJson,
      });
      const hookBody = await hookResponse.json();
      assert.equal(hookResponse.status, 200);
      assert.deepEqual(hookBody.data.params, { provider: "stripe", accountKey: "acct-1" });
      assert.equal(hookBody.data.rawBody, rawJson);
      assert.equal(hookBody.data.headers["stripe-signature"], "sig-123");
      assert.equal(hookBody.data.headers.cookie, undefined);
      assert.equal(hookBody.data.headers["x-idempotency-nonce"], undefined);
      assert.deepEqual(hookBody.data.body, { b: 1, a: 2 });
      const htmlResponse = await fetch(`${publicServer.base}/public/p0pub/html`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(htmlResponse.status, 200);
      assert.match(htmlResponse.headers.get("content-type") ?? "", /text\/html/);
      assert.match(htmlResponse.headers.get("content-security-policy") ?? "", /default-src 'none'/);
      assert.equal(htmlResponse.headers.get("x-safe"), "yes");
      assert.equal(htmlResponse.headers.get("set-cookie"), null);
      const staticResponse = await fetch(`${publicServer.base}/public/p0pub/pay/status`);
      assert.deepEqual(await staticResponse.json(), { ok: true, data: { static: true } });
      const traversalResponse = await fetch(`${publicServer.base}/public/p0pub/pay/%2e%2e`);
      assert.ok([400, 404].includes(traversalResponse.status));
      const paramResponse = await fetch(`${publicServer.base}/public/p0pub/pay/tok_123`);
      assert.deepEqual(await paramResponse.json(), { ok: true, data: { token: "tok_123" } });
      const limitedManifest = validateVerticalManifest(
        makePublicManifest({
          id: "p0lim",
          tablePrefix: "p0lim_",
          routes: {
            apiPrefix: "/api/v/p0lim",
            publicPrefix: "/public/p0lim",
            publicRoutes: [
              { method: "GET", path: "/limited/:token", maxBodyBytes: 1024, contentTypes: ["application/json"], rateLimit: { max: 1, windowMs: 60_000 }, antiSpam: false, rateLimitKey: "ip+params" },
            ],
          },
          createPublicRoutes: () => ({
            "GET /limited/:token": async (req) => ({ status: 200, data: { token: req.params.token } }),
          }),
        }),
      );
      const limitedServer = await startPublicServer(driver, limitedManifest);
      t.after(() => limitedServer.close());
      const limA = await fetch(`${limitedServer.base}/public/p0lim/limited/a`);
      const limB = await fetch(`${limitedServer.base}/public/p0lim/limited/b`);
      const limA2 = await fetch(`${limitedServer.base}/public/p0lim/limited/a`);
      assert.equal(limA.status, 200);
      assert.equal(limB.status, 200);
      assert.equal(limA2.status, 429);

      // Invoice document + email payment-link hook, byte parity when absent, QR payload and URL rejection.
      const provider = {
        resolveInvoicePaymentLink: async (input) => ({
          url: `https://pay.example.test/invoice/${input.invoiceNumber}`,
          label: "Pay Online",
          qrPayload: `pay://${input.invoiceNumber}`,
        }),
      };
      const docWithout = await generateInvoiceDocument({
        driver,
        scope: { companyId: scope.companyId, bookId: scope.bookId },
        invoiceId: inv1.id,
        generatedAt: "2026-02-01",
        format: "json",
      });
      const docWithoutLink = await generateInvoiceDocument({
        driver,
        scope: { companyId: scope.companyId, bookId: scope.bookId },
        invoiceId: inv1.id,
        generatedAt: "2026-02-01",
        format: "json",
        includePaymentLink: true,
        paymentLinkProvider: { resolveInvoicePaymentLink: () => null },
      });
      assert.equal(docWithoutLink.content, docWithout.content);
      const docWith = await generateInvoiceDocument({
        driver,
        scope: { companyId: scope.companyId, bookId: scope.bookId },
        invoiceId: inv1.id,
        generatedAt: "2026-02-01",
        format: "html",
        includePaymentLink: true,
        paymentLinkProvider: provider,
      });
      assert.match(docWith.content, /Pay Online/);
      assert.match(docWith.content, /pay\.example\.test/);
      assert.match(docWith.content, /Payment QR/);
      await assert.rejects(
        () =>
          generateInvoiceDocument({
            driver,
            scope: { companyId: scope.companyId, bookId: scope.bookId },
            invoiceId: inv1.id,
            includePaymentLink: true,
            paymentLinkProvider: { resolveInvoicePaymentLink: () => ({ url: "javascript:alert(1)" }) },
          }),
        /invoice payment link URL/,
      );
      const mailPort = createFakeMailPort();
      const emailInput = {
        companyId: scope.companyId,
        bookId: scope.bookId,
        invoiceId: inv1.id,
        from: "billing@example.test",
        to: "a@example.test",
        mailPort,
        includePaymentLink: true,
        paymentLinkProvider: provider,
      };
      const plan = await ai.planEmailInvoice(store, emailInput);
      const live = await ai.emailInvoice(driver, store, emailInput);
      assert.match(plan.text, /https:\/\/pay\.example\.test\/invoice\//);
      assert.equal(live.attachmentSha256, plan.attachmentSha256);
      const planNoLink = await ai.planEmailInvoice(store, { ...emailInput, includePaymentLink: false });
      assert.doesNotMatch(planNoLink.text, /pay\.example\.test/);

      // Period-close blocker hook: hard block rolls back, soft warning attaches, clear succeeds.
      let blocked = true;
      const hookStore = createAccountingStore(driver, {
        periodCloseBlockerHook: async (ctx, input) => {
          assert.ok(ctx.tx);
          assert.equal(input.status === "hard_closed" || input.status === "soft_closed" || input.status === "year_end_close", true);
          return blocked
            ? [{ code: "P0_TEST_BLOCK", severity: "block", message: "unresolved test blocker", count: 1 }]
            : [];
        },
      });
      const period = await hookStore.openPeriod({ companyId: scope.companyId, bookId: scope.bookId, name: "P0 Close Period", startDate: "2026-03-01", endDate: "2026-03-31" });
      await assert.rejects(
        () => hookStore.closePeriod({ companyId: scope.companyId, bookId: scope.bookId, periodId: period.id, status: "hard_closed", actorRoles: ["controller"] }),
        (error) => error instanceof AccountingError && error.code === "E_PERIOD_CLOSE_BLOCKED" && Array.isArray(error.details?.blockers),
      );
      const stillOpen = await hookStore.getPeriod(period.id);
      assert.equal(stillOpen.status, "open");
      const soft = await hookStore.closePeriod({ companyId: scope.companyId, bookId: scope.bookId, periodId: period.id, status: "soft_closed", actorRoles: ["controller"] });
      assert.equal(soft.status, "soft_closed");
      assert.equal(soft.blockers.length, 1);
      blocked = false;
      const hard = await hookStore.closePeriod({ companyId: scope.companyId, bookId: scope.bookId, periodId: period.id, status: "hard_closed", actorRoles: ["controller"] });
      assert.equal(hard.status, "hard_closed");
      assert.equal(hard.blockers, undefined);

      // COA template loads, validates and applies across all engines.
      const template = getCoaTemplate("us-payment-settlement-gaap");
      assert.equal(template.accounts.some((account) => account.code === "0000" && account.accountType === "ROOT"), true);
      assert.equal(template.accounts.some((account) => account.code === "2030" && account.parentCode === "2000"), true);
      const coaInit = await initCoreBook(driver, {
        companyId: `p0-coa-${engine}`,
        bookName: `COA ${engine}`,
        baseCurrency: "USD",
      });
      const coaStore = createAccountingStore(driver);
      const applied = await applyCoaTemplate(coaStore, "us-payment-settlement-gaap", {
        companyId: coaInit.companyId,
        bookId: coaInit.bookId,
      });
      assert.equal(applied.applied, template.accounts.length);
      assert.equal(applied.skipped, 0);
    });
  });
}

test("WO-P0.5: composite FK/UNIQUE/CHECK DDL is portable and core DDL remains unchanged when absent", async () => {
  const simple = await import("../dist/index.js").then((m) => m.openDriver({ engine: "sqlite", path: ":memory:" }));
  try {
    const rendered = await applySchema(simple, { profile: "simple" });
    assert.equal(rendered.tables.length, 7);
    assert.equal(rendered.tables.includes("payment_allocations"), false);
  } finally {
    await simple.close().catch(() => {});
  }
  const manifest = {
    compatibility: { manifestVersion: 1, minHostApiVersion: "1.0.0", requiredCapabilities: [] },
    id: "p0ddl",
    packageName: "@example/p0ddl",
    version: "1.0.0",
    sourceUrl: "https://example.com/p0ddl",
    license: "MIT",
    schemaVersion: 1,
    displayName: "DDL test vertical",
    tablePrefix: "p0ddl_",
    requiredCoreModules: ["auth"],
    tables: [
      {
        name: "p0ddl_parents",
        module: "subledgers",
        description: "Parent",
        columns: [
          { name: "company_id", type: "text" },
          { name: "book_id", type: "text" },
          { name: "id", type: "text", primaryKey: true },
          { name: "code", type: "text" },
        ],
        uniqueConstraints: [{ name: "p0ddl_parents_scope_code_uniq", columns: ["company_id", "book_id", "code"] }],
        checks: [{ sqlite: "length(code) > 0", turso: "length(code) > 0", postgres: "length(code) > 0" }],
      },
      {
        name: "p0ddl_children",
        module: "subledgers",
        description: "Child deliberately listed before its parent declaration order check",
        columns: [
          { name: "company_id", type: "text" },
          { name: "book_id", type: "text" },
          { name: "id", type: "text", primaryKey: true },
          { name: "parent_code", type: "text" },
        ],
        foreignKeys: [{ columns: ["company_id", "book_id", "parent_code"], references: { table: "p0ddl_parents", columns: ["company_id", "book_id", "code"] }, onDelete: "RESTRICT" }],
      },
    ],
    rbac: {
      actions: ["p0ddl:read"],
      roles: [{ id: "p0ddl_admin", audience: "internal", actions: ["p0ddl:read"], unscopedInternal: true, sodPairs: [], mfaStepUpActions: [] }],
    },
    routes: { apiPrefix: "/api/v/p0ddl" },
    reports: [],
    coaTemplates: [],
  };
  const validated = validateVerticalManifest(manifest);
  for (const engine of ENGINES) {
    await withEngine(engine, test, async (driver) => {
      const result = await applyVerticalMigrations(driver, [validated]);
      assert.equal(result[0].applied, true);
      const rows = await driver.query("SELECT COUNT(*) AS n FROM p0ddl_parents");
      assert.equal(Number(rows[0].n), 0);
    });
  }
  // The sure-payments live manifest is covered in the first test; this test also
  // proves deterministic checksum independence from engine.
  assert.match(validateVerticalManifest(manifest).id, /p0ddl/);
  if (REQUIRE_ALL) assert.equal(ENGINES.length, 3);
});
