// SPDX-License-Identifier: MIT
// Stage 1 inventory tests: WAC rounding/final residual, serialized lifecycle,
// returned serial semantics, fair race, atomic GL rollback, multi-account
// current/historical valuation reconciliation, reports + HTML/JSON/CSV and
// HTTP optional-route integration through the real server.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountingError,
  applyOptionalSchema,
  applySchema,
  createAccountingAuth,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../../host-node/dist/index.js";
import { startAccountingServer } from "../../host-node/dist/server.js";
import {
  InventoryStore,
  buildInventoryReportPayload,
  buildInventoryReorderPayload,
  buildInventorySerialsPayload,
  buildInventoryValuationPayload,
  getReportCatalog,
  formatMoney,
  formatQuantity,
  getPortfolioSummary,
  renderInventoryReport,
  roundHalfEvenCents,
  runInventoryTransaction,
  parseRat,
  wireRat,
} from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const UI_DIR = resolve(REPO_ROOT, "ui", "dist");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-inventory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ratEq(left, right) {
  const a = parseRat(left, "left");
  const b = parseRat(right, "right");
  return a.num * b.denom === b.num * a.denom;
}

function wireEq(actual, expected) {
  return ratEq(actual, expected);
}

async function setup(driver, t, options = {}) {
  const companyId = options.companyId ?? "inv-co";
  const init = await initCoreBook(driver, {
    companyId,
    legalName: "Inventory Test Co",
    bookName: "Inventory Test Book",
    baseCurrency: "USD",
    modules: ["multi-company", "subledgers", "advanced-gl", "inventory"],
  });
  const store = createAccountingStore(driver);
  const usd = await store.getDefaultCommodity(companyId);
  const mk = (code, name, accountType) =>
    store.createAccount({
      companyId,
      bookId: init.bookId,
      code,
      name,
      accountType,
      commodityId: usd.id,
    });
  const asset = await mk("1200", "Inventory Asset", "ASSET");
  const asset2 = await mk("1210", "Inventory Asset B", "ASSET");
  const cogs = await mk("5000", "Cost of Goods Sold", "EXPENSE");
  const offset = await mk("2100", "Inventory Clearing", "LIABILITY");
  const revenue = await mk("4000", "Sales Revenue", "INCOME");
  const inventory = new InventoryStore({ driver, accountingStore: store });
  const scope = { companyId, bookId: init.bookId };
  return { init, store, usd, inventory, scope, accounts: { asset, asset2, cogs, offset, revenue } };
}

let opCounter = 0;
function exec(driver, scope, fn, options = {}) {
  opCounter += 1;
  return runInventoryTransaction(
    driver,
    {
      companyId: scope.companyId,
      bookId: scope.bookId,
      actorId: options.actorId ?? "inventory-tester",
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      now: options.now ?? new Date("2026-12-26T12:00:00.000Z"),
    },
    fn,
  );
}

async function makeLocation(driver, scope, inv, code = "MAIN") {
  return exec(driver, scope, (ctx) =>
    inv.createLocation(ctx, { code, name: `${code} Location`, locationType: "warehouse" }),
  );
}

async function makeItem(driver, scope, inv, accounts, overrides = {}) {
  return exec(driver, scope, (ctx) =>
    inv.createItem(ctx, {
      sku: overrides.sku ?? `SKU-${opCounter}`,
      name: overrides.name ?? "Test Item",
      itemType: overrides.itemType ?? "part",
      costingMethod: overrides.costingMethod ?? "wac",
      trackSerials: overrides.trackSerials ?? false,
      defaultCost: overrides.defaultCost ?? "0",
      unitPrice: overrides.unitPrice ?? "10",
      reorderPoint: overrides.reorderPoint ?? "0",
      reorderQty: overrides.reorderQty ?? "0",
      assetAccountId: overrides.assetAccountId ?? accounts.asset.id,
      cogsAccountId: accounts.cogs.id,
      revenueAccountId: accounts.revenue.id,
    }),
  );
}

async function glBalance(store, scope, accountId) {
  const rows = await store.accountBalances(scope.bookId, ["posted"], { companyId: scope.companyId });
  const row = rows.find((entry) => entry.accountId === accountId);
  return row?.value ?? { num: 0n, denom: 1n };
}

test("Stage 1 inventory: schema DDL/applyOptionalSchema is idempotent and exposes 7 tables", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "schema.db") });
  t.after(() => driver.close());
  await applySchema(driver, { modules: ["multi-company", "subledgers", "advanced-gl", "inventory"] });
  const again = await applyOptionalSchema(driver, ["inventory"]);
  assert.equal(again.modules.includes("inventory"), true);
  const tables = (await driver.query(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)).map((row) =>
    String(row.name),
  );
  for (const name of [
    "inventory_locations",
    "inventory_items",
    "inventory_stock",
    "inventory_serials",
    "inventory_movements",
    "inventory_counts",
    "inventory_count_lines",
  ]) {
    assert.ok(tables.includes(name), `missing table ${name}`);
  }
  assert.equal(getReportCatalog().length, 3);
  assert.ok(wireEq(roundHalfEvenCents(parseRat("0.125")), "0.12"));
  assert.ok(wireEq(roundHalfEvenCents(parseRat("0.135")), "0.14"));
});

test("Stage 1 inventory: WAC partial rounding and final-unit exact zero residual", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "wac.db") });
  t.after(() => driver.close());
  const { scope, inventory, store, accounts } = await setup(driver, t);
  const location = await makeLocation(driver, scope, inventory, "WAC-LOC");
  const item = await makeItem(driver, scope, inventory, accounts, {
    sku: "WAC-1",
    costingMethod: "wac",
    defaultCost: "0",
  });

  const receipt = await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: item.id,
        locationId: location.id,
        movementDate: "2026-12-01",
        quantity: "3",
        unitCost: "3.3333",
        offsetAccountId: accounts.offset.id,
      },
      options,
    ),
  );
  assert.equal(receipt.movements.length, 1);
  assert.ok(wireEq(receipt.totalCost, "9.9999"));
  let stock = (await inventory.listStock({ ...scope, itemId: item.id }))[0];
  assert.ok(wireEq(stock.qtyOnHand, "3"));
  assert.ok(wireEq(stock.totalCost, "9.9999"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "9.9999"));

  const issue1 = await exec(driver, scope, (ctx, options) =>
    inventory.issueStock(
      ctx,
      {
        itemId: item.id,
        locationId: location.id,
        movementDate: "2026-12-02",
        quantity: "1",
      },
      options,
    ),
  );
  assert.ok(wireEq(issue1.totalCost, "3.33"));
  stock = (await inventory.listStock({ ...scope, itemId: item.id }))[0];
  assert.ok(wireEq(stock.qtyOnHand, "2"));
  assert.ok(wireEq(stock.totalCost, "6.6699"));

  const issue2 = await exec(driver, scope, (ctx, options) =>
    inventory.issueStock(
      ctx,
      {
        itemId: item.id,
        locationId: location.id,
        movementDate: "2026-12-03",
        quantity: "1",
      },
      options,
    ),
  );
  assert.ok(wireEq(issue2.totalCost, "3.33"));
  stock = (await inventory.listStock({ ...scope, itemId: item.id }))[0];
  assert.ok(wireEq(stock.totalCost, "3.3399"));

  const issueFinal = await exec(driver, scope, (ctx, options) =>
    inventory.issueStock(
      ctx,
      {
        itemId: item.id,
        locationId: location.id,
        movementDate: "2026-12-04",
        quantity: "1",
      },
      options,
    ),
  );
  assert.ok(wireEq(issueFinal.totalCost, "3.3399"));
  stock = (await inventory.listStock({ ...scope, itemId: item.id }))[0];
  assert.ok(wireEq(stock.qtyOnHand, "0"));
  assert.ok(wireEq(stock.totalCost, "0"), "final-unit issue must leave zero penny residual");
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "0"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.cogs.id), "9.9999"));

  const movements = await inventory.listMovements({ ...scope, itemId: item.id });
  assert.equal(movements.length, 4);
  const costSum = movements.reduce((sum, movement) => {
    const left = sum;
    const right = movement.totalCost;
    return { num: left.num * right.denom + right.num * left.denom, denom: left.denom * right.denom };
  }, { num: 0n, denom: 1n });
  assert.equal(costSum.num, 0n);
  assert.ok(wireEq(await inventory.getAvailableStock({ ...scope, itemId: item.id, locationId: location.id }), "0"));
});

test("Stage 1 inventory: cost-preserving transfers and cycle-count GL/stock reconciliation", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "transfer-count.db") });
  t.after(() => driver.close());
  const { scope, inventory, store, accounts } = await setup(driver, t);
  const locA = await makeLocation(driver, scope, inventory, "A");
  const locB = await makeLocation(driver, scope, inventory, "B");
  const item = await makeItem(driver, scope, inventory, accounts, {
    sku: "TRANSFER-1",
    defaultCost: "2",
  });
  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: item.id,
        locationId: locA.id,
        movementDate: "2026-12-01",
        quantity: "5",
        unitCost: "2",
        offsetAccountId: accounts.offset.id,
      },
      options,
    ),
  );
  const txBefore = Number((await driver.query("SELECT COUNT(*) AS n FROM transactions"))[0].n);
  const transfer = await exec(driver, scope, (ctx, options) =>
    inventory.transferStock(
      ctx,
      {
        itemId: item.id,
        fromLocationId: locA.id,
        toLocationId: locB.id,
        movementDate: "2026-12-02",
        quantity: "2",
      },
      options,
    ),
  );
  assert.ok(wireEq(transfer.totalCost, "4"));
  assert.equal(transfer.movements.length, 2);
  assert.equal(Number((await driver.query("SELECT COUNT(*) AS n FROM transactions"))[0].n), txBefore, "transfer posts zero GL");
  let stockA = (await inventory.listStock({ ...scope, itemId: item.id, locationId: locA.id }))[0];
  let stockB = (await inventory.listStock({ ...scope, itemId: item.id, locationId: locB.id }))[0];
  assert.ok(wireEq(stockA.qtyOnHand, "3"));
  assert.ok(wireEq(stockA.totalCost, "6"));
  assert.ok(wireEq(stockB.qtyOnHand, "2"));
  assert.ok(wireEq(stockB.totalCost, "4"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "10"));

  await exec(driver, scope, (ctx, options) =>
    inventory.transferStock(
      ctx,
      {
        itemId: item.id,
        fromLocationId: locA.id,
        toLocationId: locB.id,
        movementDate: "2026-12-03",
        quantity: "3",
      },
      options,
    ),
  );
  stockA = (await inventory.listStock({ ...scope, itemId: item.id, locationId: locA.id }))[0];
  stockB = (await inventory.listStock({ ...scope, itemId: item.id, locationId: locB.id }))[0];
  assert.ok(wireEq(stockA.totalCost, "0"));
  assert.ok(wireEq(stockB.totalCost, "10"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "10"));

  const draft = await exec(driver, scope, (ctx) =>
    inventory.createCount(ctx, {
      locationId: locB.id,
      countDate: "2026-12-04",
      reason: "shrinkage",
      expenseAccountId: accounts.cogs.id,
      lines: [{ itemId: item.id, countedQty: "3" }],
    }),
  );
  assert.equal(draft.status, "draft");
  assert.ok(wireEq(draft.varianceCost, "-4"));
  const approved = await exec(driver, scope, (ctx) => inventory.approveCount(ctx, draft.id));
  assert.equal(approved.status, "approved");
  const posted = await exec(driver, scope, (ctx, options) => inventory.postInventoryCount(ctx, draft.id, options));
  assert.equal(posted.count.status, "posted");
  assert.ok(posted.glTransaction?.id);
  assert.ok(wireEq(posted.totalCost, "-4"));
  stockB = (await inventory.listStock({ ...scope, itemId: item.id, locationId: locB.id }))[0];
  assert.ok(wireEq(stockB.qtyOnHand, "3"));
  assert.ok(wireEq(stockB.totalCost, "6"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "6"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.cogs.id), "4"));
  await assert.rejects(
    () => exec(driver, scope, (ctx) => inventory.voidCount(ctx, draft.id)),
    (error) => error instanceof AccountingError && error.code === "E_INVENTORY_IMMUTABLE",
  );
  const valuation = await buildInventoryValuationPayload(driver, { ...scope, asOf: null });
  assert.equal(valuation.totals.reconciled, true);
  assert.ok(wireEq(valuation.totals.totalValue, "6"));
});

test("Stage 1 inventory: specific-ID serial lifecycle, returned terminal state, restock and transfer", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "serials.db") });
  t.after(() => driver.close());
  const { scope, inventory, store, accounts } = await setup(driver, t);
  const locA = await makeLocation(driver, scope, inventory, "SER-A");
  const locB = await makeLocation(driver, scope, inventory, "SER-B");
  const item = await makeItem(driver, scope, inventory, accounts, {
    sku: "CHILLER",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: item.id,
        locationId: locA.id,
        movementDate: "2026-12-01",
        quantity: "2",
        unitCost: "500",
        offsetAccountId: accounts.offset.id,
        serialNumbers: "CH-1\nCH-2",
      },
      options,
    ),
  );
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "1000"));
  const issued = await exec(driver, scope, (ctx, options) =>
    inventory.issueStock(
      ctx,
      {
        itemId: item.id,
        locationId: locA.id,
        movementDate: "2026-12-02",
        quantity: "1",
        serialNumbers: ["CH-1"],
      },
      options,
    ),
  );
  assert.ok(wireEq(issued.totalCost, "500"));
  assert.equal(issued.serials[0].status, "issued");
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "500"));

  // Receipt + terminal returned out-of-stock state + restock via new receipt.
  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: item.id,
        locationId: locA.id,
        movementDate: "2026-12-03",
        quantity: "1",
        unitCost: "600",
        offsetAccountId: accounts.offset.id,
        serialNumbers: "CH-3",
      },
      options,
    ),
  );
  const returned = await exec(driver, scope, (ctx, options) =>
    inventory.returnStock(
      ctx,
      { serialNumber: "CH-3", itemId: item.id, movementDate: "2026-12-04", memo: "RMA to vendor" },
      options,
    ),
  );
  assert.equal(returned.serials[0].status, "returned");
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "500"));
  let serialRows = await inventory.listSerials({ ...scope, itemId: item.id });
  assert.equal(serialRows.find((row) => row.serialNumber === "CH-3").status, "returned");
  const serialReport = await buildInventorySerialsPayload(driver, {
    companyId: scope.companyId,
    bookId: scope.bookId,
    itemId: item.id,
  });
  assert.equal(serialReport.totals.serialCount, 3);
  assert.equal(serialReport.totals.activeSerialCount, 1);
  assert.ok(wireEq(serialReport.totals.activeSerialCost, "500"));
  assert.ok(wireEq(serialReport.totals.stockCost, "500"));
  assert.equal(serialReport.totals.reconciled, true);

  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: item.id,
        locationId: locA.id,
        movementDate: "2026-12-05",
        quantity: "1",
        unitCost: "550",
        offsetAccountId: accounts.offset.id,
        serialNumbers: ["CH-3"],
      },
      options,
    ),
  );
  serialRows = await inventory.listSerials({ ...scope, itemId: item.id });
  const restocked = serialRows.find((row) => row.serialNumber === "CH-3");
  assert.equal(restocked.status, "in_stock");
  assert.ok(wireEq(restocked.unitCost, "550"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "1050"));

  // Serialized transfer moves location without GL impact.
  const txBefore = Number((await driver.query("SELECT COUNT(*) AS n FROM transactions"))[0].n);
  const moved = await exec(driver, scope, (ctx, options) =>
    inventory.transferStock(
      ctx,
      {
        itemId: item.id,
        fromLocationId: locA.id,
        toLocationId: locB.id,
        movementDate: "2026-12-06",
        quantity: "1",
        serialNumber: "CH-2",
      },
      options,
    ),
  );
  assert.equal(moved.serials[0].locationId, locB.id);
  assert.equal(Number((await driver.query("SELECT COUNT(*) AS n FROM transactions"))[0].n), txBefore);
  const stockA = (await inventory.listStock({ ...scope, itemId: item.id, locationId: locA.id }))[0];
  const stockB = (await inventory.listStock({ ...scope, itemId: item.id, locationId: locB.id }))[0];
  assert.ok(wireEq(stockA.totalCost, "550"));
  assert.ok(wireEq(stockB.totalCost, "500"));
});

test("Stage 1 inventory: concurrent serialized chiller issue yields exactly one winner and one 409", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "race.db") });
  t.after(() => driver.close());
  const { scope, inventory, store, accounts } = await setup(driver, t);
  const location = await makeLocation(driver, scope, inventory, "RACE");
  const item = await makeItem(driver, scope, inventory, accounts, {
    sku: "RACE-CHILLER",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: item.id,
        locationId: location.id,
        movementDate: "2026-12-01",
        quantity: "1",
        unitCost: "1200",
        offsetAccountId: accounts.offset.id,
        serialNumbers: ["RACE-SN-1"],
      },
      options,
    ),
  );
  const attempt = (idempotencyKey) =>
    exec(
      driver,
      scope,
      (ctx, options) =>
        inventory.issueStock(
          ctx,
          {
            itemId: item.id,
            locationId: location.id,
            movementDate: "2026-12-02",
            quantity: "1",
            serialNumbers: ["RACE-SN-1"],
          },
          options,
        ),
      { idempotencyKey },
    );
  const settled = await Promise.allSettled([attempt("race-a"), attempt("race-b")]);
  const fulfilled = settled.filter((entry) => entry.status === "fulfilled");
  const rejected = settled.filter((entry) => entry.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  const error = rejected[0].reason;
  assert.ok(error instanceof AccountingError);
  assert.equal(error.httpStatus, 409);
  assert.ok(["E_INVENTORY_SERIAL_CONFLICT", "E_CONFLICT"].includes(error.code));
  const serial = (await inventory.listSerials({ ...scope, itemId: item.id }))[0];
  assert.equal(serial.status, "issued");
  const stock = (await inventory.listStock({ ...scope, itemId: item.id }))[0];
  assert.ok(wireEq(stock.qtyOnHand, "0"));
  assert.ok(wireEq(stock.totalCost, "0"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "0"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.cogs.id), "1200"));
  const issueMovements = (await inventory.listMovements({ ...scope, itemId: item.id })).filter(
    (movement) => movement.movementType === "issue",
  );
  assert.equal(issueMovements.length, 1);
});

test("Stage 1 inventory: failure injection after GL posting rolls back stock/serial/movement/GL atomically", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "failure.db") });
  t.after(() => driver.close());
  const { scope, inventory, store, accounts } = await setup(driver, t);
  const location = await makeLocation(driver, scope, inventory, "FAIL");
  const item = await makeItem(driver, scope, inventory, accounts, {
    sku: "FAIL-SERIAL",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  const failingStore = {
    async createTransactionInTransaction(tx, input, options) {
      await store.createTransactionInTransaction(tx, input, options);
      throw new AccountingError("E_CLI_FAILED", "injected failure after GL posting");
    },
    hasWormSchema: () => store.hasWormSchema(),
    flushStrictWorm: (companyId, bookId) => store.flushStrictWorm(companyId, bookId),
  };
  const failingInventory = new InventoryStore({ driver, accountingStore: failingStore });
  await assert.rejects(
    () =>
      exec(driver, scope, (ctx, options) =>
        failingInventory.receiveStock(
          ctx,
          {
            itemId: item.id,
            locationId: location.id,
            movementDate: "2026-12-01",
            quantity: "1",
            unitCost: "100",
            offsetAccountId: accounts.offset.id,
            serialNumbers: ["FAIL-SN-1"],
          },
          options,
        ),
      ),
    (error) => error instanceof AccountingError && error.code === "E_CLI_FAILED",
  );
  assert.equal(Number((await driver.query("SELECT COUNT(*) AS n FROM inventory_stock"))[0].n), 0);
  assert.equal(Number((await driver.query("SELECT COUNT(*) AS n FROM inventory_serials"))[0].n), 0);
  assert.equal(Number((await driver.query("SELECT COUNT(*) AS n FROM inventory_movements"))[0].n), 0);
  assert.equal(Number((await driver.query("SELECT COUNT(*) AS n FROM transactions"))[0].n), 0);
  assert.equal(Number((await driver.query("SELECT COUNT(*) AS n FROM splits"))[0].n), 0);
});

test("Stage 1 inventory: multi-account current + historical movement-reconstructed valuation reconciliation", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "valuation.db") });
  t.after(() => driver.close());
  const { scope, inventory, store, accounts } = await setup(driver, t);
  const locA = await makeLocation(driver, scope, inventory, "VAL-A");
  const locB = await makeLocation(driver, scope, inventory, "VAL-B");
  const itemA = await makeItem(driver, scope, inventory, accounts, {
    sku: "VAL-A-1",
    assetAccountId: accounts.asset.id,
  });
  const itemB = await makeItem(driver, scope, inventory, accounts, {
    sku: "VAL-B-1",
    assetAccountId: accounts.asset2.id,
  });
  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: itemA.id,
        locationId: locA.id,
        movementDate: "2026-01-05",
        quantity: "10",
        unitCost: "2",
        offsetAccountId: accounts.offset.id,
      },
      options,
    ),
  );
  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: itemB.id,
        locationId: locB.id,
        movementDate: "2026-01-06",
        quantity: "4",
        unitCost: "5",
        offsetAccountId: accounts.offset.id,
      },
      options,
    ),
  );
  await exec(driver, scope, (ctx, options) =>
    inventory.issueStock(
      ctx,
      {
        itemId: itemA.id,
        locationId: locA.id,
        movementDate: "2026-01-10",
        quantity: "3",
      },
      options,
    ),
  );
  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: itemA.id,
        locationId: locA.id,
        movementDate: "2026-01-12",
        quantity: "5",
        unitCost: "2",
        offsetAccountId: accounts.offset.id,
      },
      options,
    ),
  );
  const cutoff = await buildInventoryValuationPayload(driver, { ...scope, asOf: "2026-01-08" });
  assert.equal(cutoff.basis, "historical");
  assert.equal(cutoff.accounts.length, 2);
  assert.equal(cutoff.totals.reconciled, true);
  assert.ok(wireEq(cutoff.totals.totalValue, "40"));
  assert.ok(wireEq(cutoff.totals.glInventoryAsset, "40"));
  assert.equal(cutoff.rows.length, 2);
  assert.ok(cutoff.rows.every((row) => row.totalValue && row.totalValue.num !== "0"));
  assert.equal(cutoff.accounts.every((account) => account.reconciled), true);
  const current = await buildInventoryValuationPayload(driver, { ...scope, asOf: null });
  assert.equal(current.basis, "current");
  assert.equal(current.totals.reconciled, true);
  // 10 @2 - 3 @2 + 5 @2 = 12*2=24 on asset A; 20 on asset B => 44.
  assert.ok(wireEq(current.totals.totalValue, "44"));
  assert.ok(wireEq(current.totals.glInventoryAsset, "44"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset.id), "24"));
  assert.ok(wireEq(await glBalance(store, scope, accounts.asset2.id), "20"));

  // Tampered stock (not GL) must fail closed with E_REPORT_GUARD.
  await driver.execute(
    `UPDATE inventory_stock SET total_cost_num = total_cost_num + 100 WHERE item_id = ?`,
    [itemA.id],
  );
  await assert.rejects(
    () => buildInventoryValuationPayload(driver, { ...scope, asOf: null }),
    (error) => error instanceof AccountingError && error.code === "E_REPORT_GUARD",
  );
});

test("Stage 1 inventory: reorder report and pure <10ms report rendering", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "reports.db") });
  t.after(() => driver.close());
  const { scope, inventory, accounts } = await setup(driver, t);
  const location = await makeLocation(driver, scope, inventory, "REP-LOC");
  const item = await makeItem(driver, scope, inventory, accounts, {
    sku: "REORDER-1",
    reorderPoint: "5",
    reorderQty: "10",
  });
  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: item.id,
        locationId: location.id,
        movementDate: "2026-12-01",
        quantity: "2",
        unitCost: "1",
        offsetAccountId: accounts.offset.id,
      },
      options,
    ),
  );
  const reorder = await buildInventoryReorderPayload(driver, { ...scope });
  assert.equal(reorder.rows.length, 1);
  assert.equal(reorder.rows[0].sku, "REORDER-1");
  assert.ok(wireEq(reorder.rows[0].available, "2"));
  assert.ok(wireEq(reorder.rows[0].reorderPoint, "5"));
  const reorderArtifact = renderInventoryReport(reorder, { format: "html" });
  assert.match(reorderArtifact.html, /REORDER-1/);
  assert.match(reorderArtifact.csv, /REORDER-1/);
  assert.match(reorderArtifact.content, /Inventory Reorder/);

  // 100-row pure valuation layout must render well under the 10 ms budget.
  const rows = Array.from({ length: 100 }, (_, index) => ({
    itemId: `item-${index}`,
    sku: `SKU-${String(index).padStart(3, "0")}`,
    itemName: `Item ${index}`,
    itemType: "part",
    locationId: "loc-1",
    locationCode: "MAIN",
    locationName: "Main",
    assetAccountId: "asset-1",
    qtyOnHand: { num: "1", denom: "1" },
    qtyReserved: { num: "0", denom: "1" },
    available: { num: "1", denom: "1" },
    unitCost: { num: "10", denom: "1" },
    totalValue: { num: "10", denom: "1" },
    qtyOnHandDisplay: "1",
    qtyReservedDisplay: "0",
    availableDisplay: "1",
    unitCostDisplay: "10.00",
    totalValueDisplay: "10.00",
    totalValueGuard: 10,
  }));
  const synthetic = {
    schema: "sure-accounting-inventory-report/1",
    reportType: "inventory-valuation",
    title: "Inventory Valuation",
    generatedAt: "2026-12-26T00:00:00.000Z",
    scope: { companyId: scope.companyId, bookId: scope.bookId, bookName: "Book" },
    parameters: {},
    basis: "current",
    asOf: null,
    rows,
    accounts: [],
    totals: {
      totalValue: { num: "1000", denom: "1" },
      glInventoryAsset: { num: "1000", denom: "1" },
      difference: { num: "0", denom: "1" },
      reconciled: true,
      rowCount: 100,
    },
    guards: ["sum(rows.totalValueGuard) == totals.glInventoryAssetGuard"],
    guardStatus: "passed",
  };
  const timings = [];
  let rendered;
  for (let run = 0; run < 5; run += 1) {
    const start = process.hrtime.bigint();
    rendered = renderInventoryReport(synthetic, { format: "html" });
    timings.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  timings.sort((a, b) => a - b);
  const median = timings[2];
  assert.ok(median < 10, `100-row pure document render median ${median.toFixed(2)}ms exceeded 10ms`);
  assert.match(rendered.html, /SKU-099/);
  assert.match(rendered.json, /inventory-valuation/);
  assert.match(rendered.csv, /SKU-099/);
  assert.ok(rendered.sheetCount >= 1);

  const payload = await buildInventoryReportPayload(driver, "inventory-valuation", {
    companyId: scope.companyId,
    bookId: scope.bookId,
  }, { format: "json" });
  assert.equal(payload.reportType, "inventory-valuation");
});

test("Stage 1 inventory: HTTP routes gate on company module, RBAC-ready CRUD, reports and portfolio summary", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "server.db");
  const seed = await openDriver({ engine: "sqlite", path: dbPath });
  const init = await initCoreBook(seed, {
    companyId: "http-co",
    legalName: "HTTP Inventory Co",
    bookName: "HTTP Book",
    modules: ["multi-company", "subledgers", "advanced-gl"],
  });
  const seedStore = createAccountingStore(seed);
  const usd = await seedStore.getDefaultCommodity("http-co");
  const mk = (code, name, type) =>
    seedStore.createAccount({
      companyId: "http-co",
      bookId: init.bookId,
      code,
      name,
      accountType: type,
      commodityId: usd.id,
    });
  const asset = await mk("1200", "Inventory Asset", "ASSET");
  const cogs = await mk("5000", "COGS", "EXPENSE");
  const offset = await mk("2100", "Inventory Clearing", "LIABILITY");
  await seed.close();

  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    port: 0,
    noOpen: true,
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const jar = { csrf: "" };
  async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = { origin: base, ...(options.headers ?? {}) };
    if (jar.cookies) headers.cookie = jar.cookies;
    if (method !== "GET") {
      headers["x-csrf-token"] = jar.csrf;
      if (options.body !== undefined) headers["content-type"] = "application/json";
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) {
        jar[ pair.slice(0, at) ] = pair.slice(at + 1);
        if (pair.startsWith("sure_accounting_csrf=")) jar.csrf = pair.slice(at + 1);
      }
    }
    jar.cookies = Object.entries(jar)
      .filter(([key]) => key !== "csrf")
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, headers: response.headers, body, text };
  }
  const session = await request("/api/session");
  assert.equal(session.status, 200);
  assert.equal(session.body.data.companyModules.inventory, false);
  const deniedBeforeEnable = await request("/api/inventory/stock");
  assert.equal(deniedBeforeEnable.status, 503);
  assert.equal(deniedBeforeEnable.body.code, "E_MODULE_DISABLED");
  const enabled = await request("/api/companies/http-co/modules", {
    method: "PATCH",
    body: { inventory: true },
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.equal(enabled.body.data.companyModules.inventory, true);

  const loc = await request("/api/inventory/locations", {
    method: "POST",
    body: { code: "HTTP-LOC", name: "HTTP Location", locationType: "store" },
  });
  assert.equal(loc.status, 200, JSON.stringify(loc.body));
  const locationId = loc.body.data.location.id;
  const item = await request("/api/inventory/items", {
    method: "POST",
    body: {
      sku: "HTTP-SKU",
      name: "HTTP Item",
      itemType: "retail",
      assetAccountId: asset.id,
      cogsAccountId: cogs.id,
      reorderPoint: "5",
      reorderQty: "10",
    },
  });
  assert.equal(item.status, 200, JSON.stringify(item.body));
  const itemId = item.body.data.item.id;
  const receipt = await request("/api/inventory/receipts", {
    method: "POST",
    body: {
      itemId,
      locationId,
      movementDate: "2026-12-10",
      quantity: "4",
      unitCost: "2.5",
      offsetAccountId: offset.id,
      idempotencyKey: "http-receipt-1",
    },
  });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.ok(wireEq(receipt.body.data.totalCost, "10"));
  const replayReceipt = await request("/api/inventory/receipts", {
    method: "POST",
    body: {
      itemId,
      locationId,
      movementDate: "2026-12-10",
      quantity: "4",
      unitCost: "2.5",
      offsetAccountId: offset.id,
      idempotencyKey: "http-receipt-1",
    },
  });
  assert.equal(replayReceipt.status, 200);
  assert.equal(replayReceipt.body.data.replayed, true);
  const stock = await request("/api/inventory/stock?itemId=" + encodeURIComponent(itemId));
  assert.equal(stock.status, 200);
  assert.equal(stock.body.data.stock.length, 1);
  assert.ok(wireEq(stock.body.data.stock[0].totalCost, "10"));
  const reports = await request("/api/reports");
  assert.equal(reports.status, 200);
  assert.ok(reports.body.data.reports.some((entry) => entry.type === "inventory-valuation"));
  const valuation = await request("/api/reports/inventory-valuation?format=json");
  assert.equal(valuation.status, 200, JSON.stringify(valuation.body));
  assert.equal(valuation.body.data.totals.reconciled, true);
  assert.ok(wireEq(valuation.body.data.totals.totalValue, "10"));
  const valuationHtml = await request("/api/inventory/reports/valuation?format=html");
  assert.equal(valuationHtml.status, 200);
  assert.match(valuationHtml.headers.get("content-type") ?? "", /text\/html/);
  assert.match(valuationHtml.text, /HTTP-SKU/);
  const portfolio = await request("/api/portfolio");
  assert.equal(portfolio.status, 200);
  const portfolioCompany = portfolio.body.data.companies.find((entry) => entry.companyId === "http-co");
  assert.ok(portfolioCompany);
  assert.equal(portfolioCompany.summary.inventory.itemCount, 1);
  assert.ok(wireEq(portfolioCompany.summary.inventory.totalInventoryCost, "10"));
  const disabled = await request("/api/companies/http-co/modules", {
    method: "PATCH",
    body: { inventory: false },
  });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  const deniedAfterDisable = await request("/api/inventory/stock");
  assert.equal(deniedAfterDisable.status, 503);
});

test("Stage 1 inventory: HTTP routes enforce inventory RBAC actions (auditor read vs manage)", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "rbac.db");
  const seed = await openDriver({ engine: "sqlite", path: dbPath });
  const init = await initCoreBook(seed, {
    companyId: "rbac-co",
    legalName: "RBAC Inventory Co",
    bookName: "RBAC Book",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const seedStore = createAccountingStore(seed);
  const usd = await seedStore.getDefaultCommodity("rbac-co");
  const mk = (code, name, type) =>
    seedStore.createAccount({
      companyId: "rbac-co",
      bookId: init.bookId,
      code,
      name,
      accountType: type,
      commodityId: usd.id,
    });
  const asset = await mk("1200", "Inventory Asset", "ASSET");
  const cogs = await mk("5000", "COGS", "EXPENSE");
  const offset = await mk("2100", "Inventory Clearing", "LIABILITY");
  const auth = await createAccountingAuth({ driver: seed });
  const owner = await auth.register("inv-owner@example.test", "StrongPass1");
  await auth.assignRole({ companyId: "rbac-co", userId: owner.identity.id, role: "company_owner" });
  const auditor = await auth.register("inv-auditor@example.test", "StrongPass1");
  await auth.assignRole({ companyId: "rbac-co", userId: auditor.identity.id, role: "auditor" });
  await seed.close();

  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  function makeClient() {
    const jar = {};
    async function request(path, options = {}) {
      const method = options.method ?? "GET";
      const headers = { origin: base };
      const cookie = Object.entries(jar)
        .filter(([key]) => key !== "csrf")
        .map(([key, value]) => `${key}=${value}`)
        .join("; ");
      if (cookie) headers.cookie = cookie;
      if (method !== "GET") {
        headers["x-csrf-token"] = jar.csrf ?? "";
        if (options.body !== undefined) headers["content-type"] = "application/json";
      }
      const response = await fetch(base + path, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
      for (const line of response.headers.getSetCookie?.() ?? []) {
        const [pair] = line.split(";");
        const at = pair.indexOf("=");
        if (at > 0) {
          const key = pair.slice(0, at);
          const value = pair.slice(at + 1);
          jar[key] = value;
          if (key === "sure_accounting_csrf") jar.csrf = value;
        }
      }
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: response.status, body };
    }
    return { request, jar };
  }
  async function login(email, password) {
    const c = makeClient();
    const bootstrap = await c.request("/api/session");
    if (bootstrap.body?.data?.csrfToken) c.jar.csrf = bootstrap.body.data.csrfToken;
    const res = await c.request("/api/auth/login", { method: "POST", body: { email, password } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    c.jar.csrf = res.body.data.csrfToken;
    return c;
  }
  const ownerClient = await login("inv-owner@example.test", "StrongPass1");
  const enable = await ownerClient.request("/api/companies/rbac-co/modules", {
    method: "PATCH",
    body: { inventory: true },
  });
  assert.equal(enable.status, 200, JSON.stringify(enable.body));
  const location = await ownerClient.request("/api/inventory/locations", {
    method: "POST",
    body: { code: "RBAC-LOC", name: "RBAC Location", locationType: "warehouse" },
  });
  assert.equal(location.status, 200, JSON.stringify(location.body));
  const item = await ownerClient.request("/api/inventory/items", {
    method: "POST",
    body: {
      sku: "RBAC-SKU",
      name: "RBAC Item",
      itemType: "part",
      assetAccountId: asset.id,
      cogsAccountId: cogs.id,
    },
  });
  assert.equal(item.status, 200, JSON.stringify(item.body));

  const auditorClient = await login("inv-auditor@example.test", "StrongPass1");
  const readAllowed = await auditorClient.request("/api/inventory/stock");
  assert.equal(readAllowed.status, 200, JSON.stringify(readAllowed.body));
  const writeDenied = await auditorClient.request("/api/inventory/locations", {
    method: "POST",
    body: { code: "NOPE", name: "Denied", locationType: "store" },
  });
  assert.equal(writeDenied.status, 403, JSON.stringify(writeDenied.body));
  assert.equal(writeDenied.body.code, "E_AUTH_DENIED");
  const reportAllowed = await auditorClient.request("/api/inventory/reports/serials?format=json");
  assert.equal(reportAllowed.status, 200, JSON.stringify(reportAllowed.body));
  const receiptDenied = await auditorClient.request("/api/inventory/receipts", {
    method: "POST",
    body: {
      itemId: item.body.data.item.id,
      locationId: location.body.data.location.id,
      movementDate: "2026-12-01",
      quantity: "1",
      unitCost: "1",
      offsetAccountId: offset.id,
    },
  });
  assert.equal(receiptDenied.status, 403);
  assert.equal(receiptDenied.body.code, "E_AUTH_DENIED");
});

test("REV-RC5-001 inventory fixed-decimal formatting regression: $100.00, $1.50 and quantity 5", async (t) => {
  // Canonical model formatting fixes the prior "1.00"/"0.03"/"0.0005" bug.
  assert.equal(formatMoney(parseRat("100", "money")), "100.00");
  assert.equal(formatMoney(parseRat("1.5", "money")), "1.50");
  assert.equal(formatQuantity(parseRat("5", "qty")), "5");

  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "rational-format.db") });
  t.after(() => driver.close());
  const { scope, inventory, accounts } = await setup(driver, t);
  const location = await makeLocation(driver, scope, inventory, "FMT-LOC");
  const serialItem = await makeItem(driver, scope, inventory, accounts, {
    sku: "RAT-SER-100",
    name: "Serialized $100 asset",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
    unitPrice: "20",
  });
  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: serialItem.id,
        locationId: location.id,
        movementDate: "2026-12-10",
        quantity: "5",
        unitCost: "20",
        offsetAccountId: accounts.offset.id,
        serialNumbers: ["RF-1", "RF-2", "RF-3", "RF-4", "RF-5"],
      },
      options,
    ),
  );

  // Receipt GL description renders quantity 5 (not "0.0005").
  let descriptions = (await driver.query(
    "SELECT description FROM transactions WHERE description LIKE 'Inventory receipt %' ORDER BY created_at",
  )).map((row) => String(row.description));
  assert.ok(descriptions.includes("Inventory receipt RAT-SER-100 × 5"), JSON.stringify(descriptions));

  // Valuation report and route/portfolio totals render 100.00 and quantity 5.
  let valuation = await buildInventoryValuationPayload(driver, { ...scope, asOf: null });
  let row = valuation.rows.find((entry) => entry.sku === "RAT-SER-100");
  assert.equal(row.qtyOnHandDisplay, "5");
  assert.equal(row.availableDisplay, "5");
  assert.equal(row.unitCostDisplay, "20.00");
  assert.equal(row.totalValueDisplay, "100.00");
  let rendered = renderInventoryReport(valuation, { format: "json" });
  assert.equal(rendered.jsonData.rows.find((entry) => entry.sku === "RAT-SER-100").totalValueDisplay, "100.00");
  assert.equal(rendered.jsonData.totalsDisplay.totalValue, "100.00");
  const htmlValuation = renderInventoryReport(valuation, { format: "html" });
  assert.match(htmlValuation.html, /100\.00/);
  let portfolio = await getPortfolioSummary({ driver, ...scope });
  assert.equal(portfolio.totalInventoryCostDisplay, "100.00");

  // Serial report renders 100.00 for the five active serials before issue.
  const serial100 = await buildInventorySerialsPayload(driver, {
    companyId: scope.companyId,
    bookId: scope.bookId,
    itemId: serialItem.id,
  });
  assert.equal(serial100.totals.activeSerialCostDisplay, "100.00");
  assert.equal(serial100.totals.stockCostDisplay, "100.00");
  assert.equal(serial100.rows.every((entry) => entry.unitCostDisplay === "20.00"), true);
  const serialRendered = renderInventoryReport(serial100, { format: "html" });
  assert.match(serialRendered.html, /100\.00/);

  // Issue all five serialized units: GL description renders quantity 5.
  await exec(driver, scope, (ctx, options) =>
    inventory.issueStock(
      ctx,
      {
        itemId: serialItem.id,
        locationId: location.id,
        movementDate: "2026-12-11",
        quantity: "5",
        serialNumbers: ["RF-1", "RF-2", "RF-3", "RF-4", "RF-5"],
      },
      options,
    ),
  );
  descriptions = (await driver.query(
    "SELECT description FROM transactions WHERE description LIKE 'Inventory issue %' ORDER BY created_at",
  )).map((row) => String(row.description));
  assert.ok(descriptions.includes("Inventory issue RAT-SER-100 × 5"), JSON.stringify(descriptions));

  // Create a $1.50 serialized item: valuation, serial report and route totals render 1.50.
  const smallItem = await makeItem(driver, scope, inventory, accounts, {
    sku: "RAT-SER-150",
    name: "Serialized $1.50 asset",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
    unitPrice: "1.5",
  });
  await exec(driver, scope, (ctx, options) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: smallItem.id,
        locationId: location.id,
        movementDate: "2026-12-12",
        quantity: "1",
        unitCost: "1.5",
        offsetAccountId: accounts.offset.id,
        serialNumbers: ["RF-SMALL-1"],
      },
      options,
    ),
  );

  valuation = await buildInventoryValuationPayload(driver, { ...scope, asOf: null });
  const smallRow = valuation.rows.find((entry) => entry.sku === "RAT-SER-150");
  assert.equal(smallRow.totalValueDisplay, "1.50");
  assert.equal(smallRow.unitCostDisplay, "1.50");
  const serial150 = await buildInventorySerialsPayload(driver, {
    companyId: scope.companyId,
    bookId: scope.bookId,
    itemId: smallItem.id,
  });
  assert.equal(serial150.totals.activeSerialCostDisplay, "1.50");
  assert.equal(serial150.totals.stockCostDisplay, "1.50");
  assert.equal(serial150.rows[0].unitCostDisplay, "1.50");
  const serialSmallRendered = renderInventoryReport(serial150, { format: "csv" });
  assert.match(serialSmallRendered.csv, /1\.50/);

  // Route/portfolio summary total for the remaining stock is 1.50.
  portfolio = await getPortfolioSummary({ driver, ...scope });
  assert.equal(portfolio.totalInventoryCostDisplay, "1.50");
});
