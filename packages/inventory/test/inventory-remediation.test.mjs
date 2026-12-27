// SPDX-License-Identifier: MIT
// Stage 1 review remediations REV-S1-001..005 regression suite.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateTotp } from "@shing.wong/sure-state";
import {
  AccountingError,
  createAccountingAuth,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "../../host-node/dist/index.js";
import { startAccountingServer } from "../../host-node/dist/server.js";
import {
  InventoryStore,
  buildInventorySerialsPayload,
  parseRat,
  runInventoryTransaction,
} from "../dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const UI_DIR = resolve(REPO_ROOT, "ui", "dist");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-inventory-rev-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function wireEq(actual, expected) {
  const a = parseRat(actual, "actual");
  const b = parseRat(expected, "expected");
  return a.num * b.denom === b.num * a.denom;
}

let opCounter = 0;

function exec(driver, scope, fn, options = {}) {
  opCounter += 1;
  return runInventoryTransaction(
    driver,
    {
      companyId: scope.companyId,
      bookId: scope.bookId,
      actorId: options.actorId ?? "inventory-rev-tester",
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options.operationId ? { operationId: options.operationId } : {}),
      now: options.now ?? new Date("2026-12-26T12:00:00.000Z"),
    },
    fn,
  );
}

async function setup(driver, t, options = {}) {
  const companyId = options.companyId ?? `rev-co-${opCounter + 1}`;
  const init = await initCoreBook(driver, {
    companyId,
    legalName: "Inventory Remediation Co",
    bookName: "Remediation Book",
    baseCurrency: "USD",
    modules: ["multi-company", "subledgers", "advanced-gl", "inventory"],
  });
  const store = createAccountingStore(driver);
  const usd = await store.getDefaultCommodity(companyId);
  const mk = (code, name, accountType, extra = {}) =>
    store.createAccount({
      companyId,
      bookId: init.bookId,
      code,
      name,
      accountType,
      commodityId: usd.id,
      ...extra,
    });
  const asset = await mk("1200", "Inventory Asset", "ASSET");
  const asset2 = await mk("1210", "Inventory Asset B", "ASSET");
  const cogs = await mk("5000", "Cost of Goods Sold", "EXPENSE");
  const offset = await mk("2100", "Inventory Clearing Active", "LIABILITY");
  const revenue = await mk("4000", "Sales Revenue", "INCOME");
  const inventory = new InventoryStore({ driver, accountingStore: store });
  const scope = { companyId, bookId: init.bookId };
  return { init, store, usd, inventory, scope, accounts: { asset, asset2, cogs, offset, revenue }, mk };
}

async function makeLocation(driver, scope, inv, code) {
  return exec(driver, scope, (ctx) =>
    inv.createLocation(ctx, { code, name: `${code} Location`, locationType: "warehouse" }),
  );
}

async function makeItem(driver, scope, inv, accounts, overrides = {}) {
  return exec(driver, scope, (ctx) =>
    inv.createItem(ctx, {
      sku: overrides.sku ?? `SKU-${opCounter + 1}`,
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

async function receive(driver, scope, inv, accounts, input, options = {}) {
  return exec(
    driver,
    scope,
    (ctx) =>
      inv.receiveStock(
        ctx,
        {
          offsetAccountId: accounts.offset.id,
          ...input,
        },
        { wormSchema: false },
      ),
    options,
  );
}

async function transactionCount(driver) {
  return Number((await driver.query("SELECT COUNT(*) AS n FROM transactions"))[0].n);
}

async function movementCountForPrefix(inventory, scope, key) {
  const movements = await inventory.listMovements(scope);
  return movements.filter((movement) => movement.idempotencyKey?.startsWith(`${key}:`)).length;
}

async function expectConflict(promise) {
  await assert.rejects(
    () => promise,
    (error) => error instanceof AccountingError && error.code === "E_CONFLICT" && error.httpStatus === 409,
  );
}

test("REV-S1-001: idempotent replay precedes mutable stock/serial/WAC checks and rejects changed payloads", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "replay.db") });
  t.after(() => driver.close());
  const { scope, inventory, accounts } = await setup(driver, t);
  const loc = await makeLocation(driver, scope, inventory, "REPLAY-A");
  const loc2 = await makeLocation(driver, scope, inventory, "REPLAY-B");
  const wacItem = await makeItem(driver, scope, inventory, accounts, { sku: "REPLAY-WAC" });
  const serialItem = await makeItem(driver, scope, inventory, accounts, {
    sku: "REPLAY-SERIAL",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });

  // Serialized receipt replay after serial is already in_stock.
  const serialReceiptInput = {
    itemId: serialItem.id,
    locationId: loc.id,
    movementDate: "2026-12-01",
    quantity: "1",
    unitCost: "100",
    serialNumbers: ["REPLAY-SN-1"],
  };
  const firstSerialReceipt = await receive(
    driver,
    scope,
    inventory,
    accounts,
    serialReceiptInput,
    { idempotencyKey: "rep-serial-receipt" },
  );
  const txAfterSerialReceipt = await transactionCount(driver);
  const serialReplay = await receive(
    driver,
    scope,
    inventory,
    accounts,
    serialReceiptInput,
    { idempotencyKey: "rep-serial-receipt" },
  );
  assert.equal(serialReplay.replayed, true);
  assert.equal(serialReplay.movements.length, 1);
  assert.equal(serialReplay.serials.length, 1);
  assert.equal(serialReplay.serials[0].status, "in_stock");
  assert.ok(wireEq(serialReplay.totalCost, "100"));
  assert.equal(serialReplay.glTransaction?.id, firstSerialReceipt.glTransaction?.id);
  assert.equal(serialReplay.glTransaction?.status, "posted");
  assert.ok(wireEq(serialReplay.stock?.totalCost, "100"));
  assert.equal(await transactionCount(driver), txAfterSerialReceipt);
  assert.equal(await movementCountForPrefix(inventory, scope, "rep-serial-receipt"), 1);
  await expectConflict(
    receive(
      driver,
      scope,
      inventory,
      accounts,
      { ...serialReceiptInput, unitCost: "101" },
      { idempotencyKey: "rep-serial-receipt" },
    ),
  );
  await expectConflict(
    receive(
      driver,
      scope,
      inventory,
      accounts,
      { ...serialReceiptInput, offsetAccountId: accounts.revenue.id },
      { idempotencyKey: "rep-serial-receipt" },
    ),
  );

  // WAC final-unit issue replay after stock hits zero.
  await receive(
    driver,
    scope,
    inventory,
    accounts,
    {
      itemId: wacItem.id,
      locationId: loc.id,
      movementDate: "2026-12-01",
      quantity: "3",
      unitCost: "10",
    },
    { idempotencyKey: "rep-wac-final-receipt" },
  );
  const finalIssueInput = {
    itemId: wacItem.id,
    locationId: loc.id,
    movementDate: "2026-12-02",
    quantity: "3",
  };
  const finalIssue = await exec(driver, scope, (ctx) =>
    inventory.issueStock(ctx, finalIssueInput, { wormSchema: false }),
    { idempotencyKey: "rep-wac-final" },
  );
  assert.ok(wireEq(finalIssue.totalCost, "30"));
  const txAfterFinalIssue = await transactionCount(driver);
  const finalIssueReplay = await exec(driver, scope, (ctx) =>
    inventory.issueStock(ctx, finalIssueInput, { wormSchema: false }),
    { idempotencyKey: "rep-wac-final" },
  );
  assert.equal(finalIssueReplay.replayed, true);
  assert.equal(finalIssueReplay.movements.length, 1);
  assert.ok(wireEq(finalIssueReplay.totalCost, "30"));
  assert.ok(wireEq(finalIssueReplay.stock?.qtyOnHand, "0"));
  assert.ok(wireEq(finalIssueReplay.stock?.totalCost, "0"));
  assert.equal(finalIssueReplay.glTransaction?.id, finalIssue.glTransaction?.id);
  assert.equal(finalIssueReplay.glTransaction?.status, "posted");
  assert.equal(await transactionCount(driver), txAfterFinalIssue);
  await expectConflict(
    exec(driver, scope, (ctx) =>
      inventory.issueStock(ctx, { ...finalIssueInput, quantity: "1" }, { wormSchema: false }),
      { idempotencyKey: "rep-wac-final" },
    ),
  );

  // WAC partial issue replay after the moving-average cost changes.
  await receive(
    driver,
    scope,
    inventory,
    accounts,
    {
      itemId: wacItem.id,
      locationId: loc.id,
      movementDate: "2026-12-03",
      quantity: "2",
      unitCost: "10",
    },
  );
  const changingIssueInput = {
    itemId: wacItem.id,
    locationId: loc.id,
    movementDate: "2026-12-04",
    quantity: "1",
  };
  const changingIssue = await exec(driver, scope, (ctx) =>
    inventory.issueStock(ctx, changingIssueInput, { wormSchema: false }),
    { idempotencyKey: "rep-wac-changing" },
  );
  assert.ok(wireEq(changingIssue.totalCost, "10"));
  await receive(
    driver,
    scope,
    inventory,
    accounts,
    {
      itemId: wacItem.id,
      locationId: loc.id,
      movementDate: "2026-12-05",
      quantity: "5",
      unitCost: "20",
    },
  );
  const stockBeforeChangingReplay = (await inventory.listStock({ ...scope, itemId: wacItem.id }))[0];
  const txBeforeChangingReplay = await transactionCount(driver);
  const changingReplay = await exec(driver, scope, (ctx) =>
    inventory.issueStock(ctx, changingIssueInput, { wormSchema: false }),
    { idempotencyKey: "rep-wac-changing" },
  );
  assert.equal(changingReplay.replayed, true);
  assert.ok(wireEq(changingReplay.totalCost, "10"));
  assert.ok(wireEq(changingReplay.stock?.totalCost, stockBeforeChangingReplay.totalCost));
  assert.ok(wireEq(changingReplay.stock?.qtyOnHand, stockBeforeChangingReplay.qtyOnHand));
  assert.equal(changingReplay.glTransaction?.id, changingIssue.glTransaction?.id);
  assert.equal(changingReplay.glTransaction?.status, "posted");
  assert.equal(await transactionCount(driver), txBeforeChangingReplay);
  await expectConflict(
    exec(driver, scope, (ctx) =>
      inventory.issueStock(ctx, { ...changingIssueInput, memo: "different" }, { wormSchema: false }),
      { idempotencyKey: "rep-wac-changing" },
    ),
  );

  // Transfer replay.
  await receive(
    driver,
    scope,
    inventory,
    accounts,
    {
      itemId: wacItem.id,
      locationId: loc2.id,
      movementDate: "2026-12-01",
      quantity: "5",
      unitCost: "2",
    },
    { idempotencyKey: "rep-transfer-receipt" },
  );
  const transferInput = {
    itemId: wacItem.id,
    fromLocationId: loc2.id,
    toLocationId: loc.id,
    movementDate: "2026-12-06",
    quantity: "2",
  };
  const transfer = await exec(driver, scope, (ctx) => inventory.transferStock(ctx, transferInput), {
    idempotencyKey: "rep-transfer",
  });
  assert.ok(wireEq(transfer.totalCost, "4"));
  const txBeforeTransferReplay = await transactionCount(driver);
  const transferReplay = await exec(driver, scope, (ctx) => inventory.transferStock(ctx, transferInput), {
    idempotencyKey: "rep-transfer",
  });
  assert.equal(transferReplay.replayed, true);
  assert.equal(transferReplay.movements.length, 2);
  assert.ok(wireEq(transferReplay.totalCost, "4"));
  assert.ok(wireEq(transferReplay.stock?.qtyOnHand, "3"));
  assert.ok(wireEq(transferReplay.stock?.totalCost, "6"));
  assert.ok(wireEq(transferReplay.toStock?.qtyOnHand, "8"));
  assert.ok(wireEq(transferReplay.toStock?.totalCost, "114"));
  assert.equal(transferReplay.glTransaction, null);
  assert.equal(await transactionCount(driver), txBeforeTransferReplay);
  assert.equal(await movementCountForPrefix(inventory, scope, "rep-transfer"), 2);
  await expectConflict(
    exec(driver, scope, (ctx) => inventory.transferStock(ctx, { ...transferInput, quantity: "1" }), {
      idempotencyKey: "rep-transfer",
    }),
  );

  // Reservation and release replays (WAC).
  const reservationItem = await makeItem(driver, scope, inventory, accounts, { sku: "REPLAY-RESERVE" });
  await receive(
    driver,
    scope,
    inventory,
    accounts,
    {
      itemId: reservationItem.id,
      locationId: loc.id,
      movementDate: "2026-12-01",
      quantity: "5",
      unitCost: "1",
    },
  );
  const reserveInput = {
    itemId: reservationItem.id,
    locationId: loc.id,
    quantity: "3",
    proposalId: "PROP-REPLAY",
    memo: "reserve replay",
  };
  const reserve = await exec(driver, scope, (ctx) => inventory.reserveForProposal(ctx, reserveInput), {
    idempotencyKey: "rep-reserve",
  });
  assert.equal(reserve.movements.length, 1);
  const reserveReplay = await exec(driver, scope, (ctx) => inventory.reserveForProposal(ctx, reserveInput), {
    idempotencyKey: "rep-reserve",
  });
  assert.equal(reserveReplay.replayed, true);
  assert.equal(reserveReplay.movements.length, 1);
  assert.ok(wireEq(reserveReplay.stock?.qtyOnHand, "5"));
  assert.ok(wireEq(reserveReplay.stock?.qtyReserved, "3"));
  assert.ok(wireEq(reserveReplay.totalCost, "0"));
  assert.equal(reserveReplay.glTransaction, null);
  await expectConflict(
    exec(driver, scope, (ctx) => inventory.reserveForProposal(ctx, { ...reserveInput, quantity: "2" }), {
      idempotencyKey: "rep-reserve",
    }),
  );
  const releaseInput = {
    itemId: reservationItem.id,
    locationId: loc.id,
    quantity: "3",
    proposalId: "PROP-REPLAY",
    memo: "release replay",
  };
  const release = await exec(driver, scope, (ctx) => inventory.releaseReservation(ctx, releaseInput), {
    idempotencyKey: "rep-release",
  });
  assert.equal(release.movements.length, 1);
  const releaseReplay = await exec(driver, scope, (ctx) => inventory.releaseReservation(ctx, releaseInput), {
    idempotencyKey: "rep-release",
  });
  assert.equal(releaseReplay.replayed, true);
  assert.equal(releaseReplay.movements.length, 1);
  assert.ok(wireEq(releaseReplay.stock?.qtyReserved, "0"));
  await expectConflict(
    exec(driver, scope, (ctx) => inventory.releaseReservation(ctx, { ...releaseInput, memo: "changed" }), {
      idempotencyKey: "rep-release",
    }),
  );

  // Serialized reservation/release replay after immutable status changes.
  const serialReserveInput = {
    itemId: serialItem.id,
    locationId: loc.id,
    quantity: "1",
    proposalId: "SER-PROP",
    serialNumbers: ["REPLAY-SN-1"],
    memo: "serial reserve",
  };
  await exec(driver, scope, (ctx) => inventory.reserveForProposal(ctx, serialReserveInput), {
    idempotencyKey: "rep-serial-reserve",
  });
  const serialReserveReplay = await exec(driver, scope, (ctx) =>
    inventory.reserveForProposal(ctx, serialReserveInput),
  { idempotencyKey: "rep-serial-reserve" });
  assert.equal(serialReserveReplay.replayed, true);
  assert.equal(serialReserveReplay.serials[0]?.status, "reserved");
  assert.ok(wireEq(serialReserveReplay.stock?.qtyReserved, "1"));
  await expectConflict(
    exec(driver, scope, (ctx) => inventory.reserveForProposal(ctx, { ...serialReserveInput, jobId: "JOB-X" }), {
      idempotencyKey: "rep-serial-reserve",
    }),
  );
  const serialReleaseInput = {
    itemId: serialItem.id,
    locationId: loc.id,
    quantity: "1",
    proposalId: "SER-PROP",
    serialNumbers: ["REPLAY-SN-1"],
    memo: "serial release",
  };
  await exec(driver, scope, (ctx) => inventory.releaseReservation(ctx, serialReleaseInput), {
    idempotencyKey: "rep-serial-release",
  });
  const serialReleaseReplay = await exec(driver, scope, (ctx) =>
    inventory.releaseReservation(ctx, serialReleaseInput),
  { idempotencyKey: "rep-serial-release" });
  assert.equal(serialReleaseReplay.replayed, true);
  assert.equal(serialReleaseReplay.serials[0]?.status, "in_stock");
  assert.ok(wireEq(serialReleaseReplay.stock?.qtyReserved, "0"));

  // Serial return replay after terminal returned state.
  const returnInput = {
    serialNumber: "REPLAY-SN-1",
    itemId: serialItem.id,
    locationId: loc.id,
    movementDate: "2026-12-07",
    memo: "return replay",
  };
  const returned = await exec(driver, scope, (ctx) =>
    inventory.returnStock(ctx, { ...returnInput, offsetAccountId: accounts.offset.id }, { wormSchema: false }),
    { idempotencyKey: "rep-return" },
  );
  assert.equal(returned.serials?.[0]?.status, "returned");
  const txAfterReturn = await transactionCount(driver);
  const returnReplay = await exec(driver, scope, (ctx) =>
    inventory.returnStock(ctx, { ...returnInput, offsetAccountId: accounts.offset.id }, { wormSchema: false }),
    { idempotencyKey: "rep-return" },
  );
  assert.equal(returnReplay.replayed, true);
  assert.equal(returnReplay.movements.length, 1);
  assert.equal(returnReplay.serials?.[0]?.status, "returned");
  assert.ok(wireEq(returnReplay.totalCost, "100"));
  assert.ok(wireEq(returnReplay.stock?.qtyOnHand, "0"));
  assert.ok(wireEq(returnReplay.stock?.totalCost, "0"));
  assert.equal(returnReplay.glTransaction?.id, returned.glTransaction?.id);
  assert.equal(returnReplay.glTransaction?.status, "posted");
  assert.equal(await transactionCount(driver), txAfterReturn);
  await expectConflict(
    exec(driver, scope, (ctx) =>
      inventory.returnStock(ctx, { ...returnInput, memo: "changed" }, { wormSchema: false }),
      { idempotencyKey: "rep-return" },
    ),
  );
});

test("REV-S1-002: filtered serials report scopes stock reconciliation and guards active serials independent of status filter", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "serials-report.db") });
  t.after(() => driver.close());
  const { scope, inventory, accounts } = await setup(driver, t);
  const locA = await makeLocation(driver, scope, inventory, "SR-A");
  const locB = await makeLocation(driver, scope, inventory, "SR-B");
  const locC = await makeLocation(driver, scope, inventory, "SR-C");
  const itemA = await makeItem(driver, scope, inventory, accounts, {
    sku: "SR-ITEM-A",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  const itemB = await makeItem(driver, scope, inventory, accounts, {
    sku: "SR-ITEM-B",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  // A/locA: issued, stock 0.
  await receive(driver, scope, inventory, accounts, {
    itemId: itemA.id,
    locationId: locA.id,
    movementDate: "2026-12-01",
    quantity: "1",
    unitCost: "100",
    serialNumbers: ["SN-A1"],
  });
  await exec(driver, scope, (ctx) =>
    inventory.issueStock(
      ctx,
      {
        itemId: itemA.id,
        locationId: locA.id,
        movementDate: "2026-12-02",
        quantity: "1",
        serialNumbers: ["SN-A1"],
      },
      { wormSchema: false },
    ),
  );
  // A/locB: returned, stock 0.
  await receive(driver, scope, inventory, accounts, {
    itemId: itemA.id,
    locationId: locB.id,
    movementDate: "2026-12-01",
    quantity: "1",
    unitCost: "200",
    serialNumbers: ["SN-A2"],
  });
  await exec(driver, scope, (ctx) =>
    inventory.returnStock(
      ctx,
      {
        itemId: itemA.id,
        locationId: locB.id,
        movementDate: "2026-12-03",
        serialNumber: "SN-A2",
      },
      { wormSchema: false },
    ),
  );
  // A/locC: active, stock 75.
  await receive(driver, scope, inventory, accounts, {
    itemId: itemA.id,
    locationId: locC.id,
    movementDate: "2026-12-01",
    quantity: "1",
    unitCost: "75",
    serialNumbers: ["SN-A3"],
  });
  // B/locA: active, stock 300.
  await receive(driver, scope, inventory, accounts, {
    itemId: itemB.id,
    locationId: locA.id,
    movementDate: "2026-12-01",
    quantity: "1",
    unitCost: "300",
    serialNumbers: ["SN-B1"],
  });

  const issuedALocA = await buildInventorySerialsPayload(driver, {
    companyId: scope.companyId,
    bookId: scope.bookId,
    itemId: itemA.id,
    locationId: locA.id,
    status: "issued",
  });
  assert.equal(issuedALocA.rows.length, 1);
  assert.equal(issuedALocA.rows[0].serialNumber, "SN-A1");
  assert.equal(issuedALocA.totals.activeSerialCount, 0);
  assert.ok(wireEq(issuedALocA.totals.activeSerialCost, "0"));
  assert.ok(wireEq(issuedALocA.totals.stockCost, "0"));
  assert.equal(issuedALocA.totals.reconciled, true);

  const returnedALocB = await buildInventorySerialsPayload(driver, {
    companyId: scope.companyId,
    bookId: scope.bookId,
    itemId: itemA.id,
    locationId: locB.id,
    status: "returned",
  });
  assert.equal(returnedALocB.rows.length, 1);
  assert.equal(returnedALocB.rows[0].serialNumber, "SN-A2");
  assert.equal(returnedALocB.totals.activeSerialCount, 0);
  assert.ok(wireEq(returnedALocB.totals.activeSerialCost, "0"));
  assert.ok(wireEq(returnedALocB.totals.stockCost, "0"));

  // Status filter hides active serial on locC, but invariant still evaluates
  // all active serials in the item/location scope.
  const issuedALocC = await buildInventorySerialsPayload(driver, {
    companyId: scope.companyId,
    bookId: scope.bookId,
    itemId: itemA.id,
    locationId: locC.id,
    status: "issued",
  });
  assert.equal(issuedALocC.rows.length, 0);
  assert.equal(issuedALocC.totals.activeSerialCount, 1);
  assert.ok(wireEq(issuedALocC.totals.activeSerialCost, "75"));
  assert.ok(wireEq(issuedALocC.totals.stockCost, "75"));
  assert.equal(issuedALocC.totals.reconciled, true);

  // Location-only scope includes both A issued and B active at locA.
  const issuedLocA = await buildInventorySerialsPayload(driver, {
    companyId: scope.companyId,
    bookId: scope.bookId,
    locationId: locA.id,
    status: "issued",
  });
  assert.equal(issuedLocA.rows.length, 1);
  assert.equal(issuedLocA.totals.activeSerialCount, 1);
  assert.ok(wireEq(issuedLocA.totals.activeSerialCost, "300"));
  assert.ok(wireEq(issuedLocA.totals.stockCost, "300"));
  assert.equal(issuedLocA.totals.reconciled, true);

  // Tampered stock must fail closed even when display status excludes active serial.
  await driver.execute(
    "UPDATE inventory_stock SET total_cost_num = total_cost_num + 1 WHERE item_id = ? AND location_id = ?",
    [itemA.id, locC.id],
  );
  await assert.rejects(
    () =>
      buildInventorySerialsPayload(driver, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        itemId: itemA.id,
        locationId: locC.id,
        status: "issued",
      }),
    (error) => error instanceof AccountingError && error.code === "E_REPORT_GUARD",
  );
});

test("REV-S1-003: stock invariants, serialized count/reservation guards, item immutability and WAC race", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "invariants.db") });
  t.after(() => driver.close());
  const { scope, inventory, accounts, store } = await setup(driver, t);
  const loc = await makeLocation(driver, scope, inventory, "INV-A");
  const loc2 = await makeLocation(driver, scope, inventory, "INV-B");

  // Item immutability history guards + stale expectedVersion conflict.
  const immutableItem = await makeItem(driver, scope, inventory, accounts, { sku: "IMMUTABLE-ITEM" });
  const changedAccount = await exec(driver, scope, (ctx) =>
    inventory.updateItem(ctx, {
      id: immutableItem.id,
      expectedVersion: immutableItem.version,
      assetAccountId: accounts.asset2.id,
    }),
  );
  assert.equal(changedAccount.assetAccountId, accounts.asset2.id);
  await assert.rejects(
    () =>
      exec(driver, scope, (ctx) =>
        inventory.updateItem(ctx, {
          id: immutableItem.id,
          expectedVersion: immutableItem.version,
          name: "Stale Name",
        }),
      ),
    (error) => error instanceof AccountingError && error.code === "E_CONFLICT" && error.httpStatus === 409,
  );
  await receive(driver, scope, inventory, accounts, {
    itemId: immutableItem.id,
    locationId: loc.id,
    movementDate: "2026-12-01",
    quantity: "2",
    unitCost: "5",
  });
  for (const patch of [
    { assetAccountId: accounts.asset.id },
    { costingMethod: "specific_id" },
    { trackSerials: true },
  ]) {
    await assert.rejects(
      () => exec(driver, scope, (ctx) => inventory.updateItem(ctx, { id: immutableItem.id, ...patch })),
      (error) => error instanceof AccountingError && error.code === "E_INVENTORY_IMMUTABLE",
    );
  }

  // Non-zero stock without movements still blocks protected item changes.
  const stockOnlyItem = await makeItem(driver, scope, inventory, accounts, { sku: "STOCK-ONLY" });
  await driver.execute(
    `INSERT INTO inventory_stock (id, company_id, book_id, item_id, location_id, qty_on_hand_num, qty_on_hand_denom, ` +
      `qty_reserved_num, qty_reserved_denom, total_cost_num, total_cost_denom, version, updated_at) ` +
      `VALUES ('stock-only-row', ?, ?, ?, ?, 1, 1, 0, 1, 2, 1, 1, '2026-12-01T00:00:00.000Z')`,
    [scope.companyId, scope.bookId, stockOnlyItem.id, loc2.id],
  );
  await assert.rejects(
    () =>
      exec(driver, scope, (ctx) =>
        inventory.updateItem(ctx, { id: stockOnlyItem.id, assetAccountId: accounts.asset2.id }),
      ),
    (error) => error instanceof AccountingError && error.code === "E_INVENTORY_IMMUTABLE",
  );

  // Serialized count non-zero variance rejected.
  const serialItem = await makeItem(driver, scope, inventory, accounts, {
    sku: "COUNT-SERIAL",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  await receive(driver, scope, inventory, accounts, {
    itemId: serialItem.id,
    locationId: loc.id,
    movementDate: "2026-12-01",
    quantity: "1",
    unitCost: "25",
    serialNumbers: ["CNT-SN-1"],
  });
  await assert.rejects(
    () =>
      exec(driver, scope, (ctx) =>
        inventory.createCount(ctx, {
          locationId: loc.id,
          countDate: "2026-12-02",
          reason: "shrinkage",
          expenseAccountId: accounts.cogs.id,
          lines: [{ itemId: serialItem.id, countedQty: "0" }],
        }),
      ),
    (error) => error instanceof AccountingError && error.code === "E_INVENTORY_IMMUTABLE",
  );

  // Count posting cannot reduce stock below qtyReserved.
  const countItem = await makeItem(driver, scope, inventory, accounts, { sku: "COUNT-RESERVED" });
  await receive(driver, scope, inventory, accounts, {
    itemId: countItem.id,
    locationId: loc2.id,
    movementDate: "2026-12-01",
    quantity: "5",
    unitCost: "10",
  });
  await exec(driver, scope, (ctx) =>
    inventory.reserveForProposal(ctx, {
      itemId: countItem.id,
      locationId: loc2.id,
      quantity: "3",
      proposalId: "COUNT-PROP",
    }),
  );
  const count = await exec(driver, scope, (ctx) =>
    inventory.createCount(ctx, {
      locationId: loc2.id,
      countDate: "2026-12-02",
      reason: "shrinkage",
      expenseAccountId: accounts.cogs.id,
      lines: [{ itemId: countItem.id, countedQty: "2" }],
    }),
  );
  await exec(driver, scope, (ctx) => inventory.approveCount(ctx, count.id));
  await assert.rejects(
    () =>
      exec(driver, scope, (ctx) =>
        inventory.postInventoryCount(ctx, count.id, { wormSchema: false }),
      ),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_INVENTORY_INSUFFICIENT_STOCK" &&
      error.httpStatus === 409,
  );
  const countStock = (await inventory.listStock({ ...scope, itemId: countItem.id }))[0];
  assert.ok(wireEq(countStock.qtyOnHand, "5"));
  assert.ok(wireEq(countStock.qtyReserved, "3"));
  assert.ok(wireEq(countStock.totalCost, "50"));
  assert.equal((await inventory.getCount({ ...scope, id: count.id })).status, "approved");

  // Reserved-serial ownership and exact reserved consumption count.
  const reserveSerialItem = await makeItem(driver, scope, inventory, accounts, {
    sku: "RESERVE-SERIAL",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  await receive(driver, scope, inventory, accounts, {
    itemId: reserveSerialItem.id,
    locationId: loc2.id,
    movementDate: "2026-12-01",
    quantity: "3",
    unitCost: "100",
    serialNumbers: ["RS-S1", "RS-S2", "RS-S3"],
  });
  await exec(driver, scope, (ctx) =>
    inventory.reserveForProposal(ctx, {
      itemId: reserveSerialItem.id,
      locationId: loc2.id,
      quantity: "1",
      proposalId: "PROP-OWNER-A",
      serialNumbers: ["RS-S1"],
    }),
  );
  // Issue two in_stock serials while one different serial is reserved; the
  // reserved quantity must stay intact (exact zero reserved issued).
  const issuedInStock = await exec(driver, scope, (ctx) =>
    inventory.issueStock(
      ctx,
      {
        itemId: reserveSerialItem.id,
        locationId: loc2.id,
        movementDate: "2026-12-02",
        quantity: "2",
        serialNumbers: ["RS-S2", "RS-S3"],
        proposalId: "PROP-OWNER-A",
      },
      { wormSchema: false },
    ),
  );
  assert.equal(issuedInStock.serials?.every((serial) => serial.status === "issued"), true);
  let rsStock = (await inventory.listStock({ ...scope, itemId: reserveSerialItem.id, locationId: loc2.id }))[0];
  assert.ok(wireEq(rsStock.qtyOnHand, "1"));
  assert.ok(wireEq(rsStock.qtyReserved, "1"));
  assert.ok(wireEq(rsStock.totalCost, "100"));

  const otherSerialItem = await makeItem(driver, scope, inventory, accounts, {
    sku: "OTHER-SERIAL",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  await receive(driver, scope, inventory, accounts, {
    itemId: otherSerialItem.id,
    locationId: loc2.id,
    movementDate: "2026-12-01",
    quantity: "1",
    unitCost: "50",
    serialNumbers: ["OS-S1"],
  });
  await exec(driver, scope, (ctx) =>
    inventory.reserveForProposal(ctx, {
      itemId: otherSerialItem.id,
      locationId: loc2.id,
      quantity: "1",
      proposalId: "PROP-OWNER-B",
      serialNumbers: ["OS-S1"],
    }),
  );
  // allowReserved=true must never steal another proposal's reservation.
  await assert.rejects(
    () =>
      exec(driver, scope, (ctx) =>
        inventory.issueForInvoiceOrProject(
          ctx,
          {
            itemId: otherSerialItem.id,
            locationId: loc2.id,
            movementDate: "2026-12-02",
            quantity: "1",
            serialNumbers: ["OS-S1"],
            proposalId: "PROP-OWNER-A",
          },
          { wormSchema: false },
        ),
      ),
    (error) =>
      error instanceof AccountingError &&
      error.code === "E_INVENTORY_SERIAL_CONFLICT" &&
      error.httpStatus === 409,
  );
  const issuedReserved = await exec(driver, scope, (ctx) =>
    inventory.issueStock(
      ctx,
      {
        itemId: reserveSerialItem.id,
        locationId: loc2.id,
        movementDate: "2026-12-03",
        quantity: "1",
        serialNumbers: ["RS-S1"],
        proposalId: "PROP-OWNER-A",
      },
      { wormSchema: false },
    ),
  );
  assert.equal(issuedReserved.serials?.[0]?.status, "issued");
  rsStock = (await inventory.listStock({ ...scope, itemId: reserveSerialItem.id, locationId: loc2.id }))[0];
  assert.ok(wireEq(rsStock.qtyOnHand, "0"));
  assert.ok(wireEq(rsStock.qtyReserved, "0"));
  assert.ok(wireEq(rsStock.totalCost, "0"));

  // Concurrent WAC race: exactly one full issue succeeds, the other gets 409.
  const raceItem = await makeItem(driver, scope, inventory, accounts, { sku: "WAC-RACE" });
  await receive(driver, scope, inventory, accounts, {
    itemId: raceItem.id,
    locationId: loc.id,
    movementDate: "2026-12-01",
    quantity: "5",
    unitCost: "10",
  });
  const attemptRace = (key) =>
    exec(
      driver,
      scope,
      (ctx) =>
        inventory.issueStock(
          ctx,
          {
            itemId: raceItem.id,
            locationId: loc.id,
            movementDate: "2026-12-02",
            quantity: "5",
          },
          { wormSchema: false },
        ),
      { idempotencyKey: key },
    );
  const settled = await Promise.allSettled([attemptRace("wac-race-a"), attemptRace("wac-race-b")]);
  assert.equal(settled.filter((entry) => entry.status === "fulfilled").length, 1);
  const rejected = settled.filter((entry) => entry.status === "rejected");
  assert.equal(rejected.length, 1);
  assert.ok(rejected[0].reason instanceof AccountingError);
  assert.equal(rejected[0].reason.httpStatus, 409);
  assert.ok(["E_CONFLICT", "E_INVENTORY_INSUFFICIENT_STOCK"].includes(rejected[0].reason.code));
  const raceStock = (await inventory.listStock({ ...scope, itemId: raceItem.id, locationId: loc.id }))[0];
  assert.ok(wireEq(raceStock.qtyOnHand, "0"));
  assert.ok(wireEq(raceStock.totalCost, "0"));
  const raceIssues = (await inventory.listMovements({ ...scope, itemId: raceItem.id })).filter(
    (movement) => movement.movementType === "issue",
  );
  assert.equal(raceIssues.length, 1);
});

test("REV-S1-004: getAvailableStock(ctx, input) uses ctx.tx and inherits validated scope", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "available.db") });
  t.after(() => driver.close());
  const { scope, inventory, accounts } = await setup(driver, t);
  const loc = await makeLocation(driver, scope, inventory, "AVAIL-LOC");
  const item = await makeItem(driver, scope, inventory, accounts, { sku: "AVAIL-ITEM" });

  let insideAvailable = null;
  await assert.rejects(
    async () => {
      await driver.withTransaction(async (tx) => {
        const ctx = {
          tx,
          companyId: scope.companyId,
          bookId: scope.bookId,
          actorId: "avail-tester",
          operationId: "uncommitted-availability-op",
          now: new Date("2026-12-26T12:00:00.000Z"),
        };
        await inventory.receiveStock(
          ctx,
          {
            itemId: item.id,
            locationId: loc.id,
            movementDate: "2026-12-01",
            quantity: "7",
            unitCost: "3",
            offsetAccountId: accounts.offset.id,
          },
          { wormSchema: false },
        );
        insideAvailable = await inventory.getAvailableStock(ctx, {
          itemId: item.id,
          locationId: loc.id,
        });
        await assert.rejects(
          () =>
            inventory.getAvailableStock(ctx, {
              companyId: "other-company",
              itemId: item.id,
              locationId: loc.id,
            }),
          (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
        );
        throw new Error("rollback-sentinel");
      });
    },
    (error) => error instanceof Error && error.message === "rollback-sentinel",
  );
  assert.ok(wireEq(insideAvailable, "7"));
  assert.ok(
    wireEq(
      await inventory.getAvailableStock({
        ...scope,
        itemId: item.id,
        locationId: loc.id,
      }),
      "0",
    ),
  );

  await exec(driver, scope, async (ctx) => {
    await inventory.receiveStock(
      ctx,
      {
        itemId: item.id,
        locationId: loc.id,
        movementDate: "2026-12-01",
        quantity: "4",
        unitCost: "3",
        offsetAccountId: accounts.offset.id,
      },
      { wormSchema: false },
    );
    assert.ok(
      wireEq(
        await inventory.getAvailableStock(ctx, { itemId: item.id, locationId: loc.id }),
        "4",
      ),
    );
    return null;
  });
  assert.ok(
    wireEq(
      await inventory.getAvailableStock({
        ...scope,
        itemId: item.id,
        locationId: loc.id,
      }),
      "4",
    ),
  );
});

test("REV-S1-005a: receipt default Inventory Clearing lookup skips archived and placeholder accounts", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "clearing.db") });
  t.after(() => driver.close());
  const { scope, inventory, accounts, mk } = await setup(driver, t);
  const archived = await mk("1900", "Inventory Clearing Archived", "LIABILITY", { archived: true });
  const placeholder = await mk("1950", "Accrued Purchases Placeholder", "LIABILITY", {
    placeholder: true,
  });
  const loc = await makeLocation(driver, scope, inventory, "CLEAR-LOC");
  const item = await makeItem(driver, scope, inventory, accounts, { sku: "CLEAR-ITEM" });
  const receipt = await exec(driver, scope, (ctx) =>
    inventory.receiveStock(
      ctx,
      {
        itemId: item.id,
        locationId: loc.id,
        movementDate: "2026-12-01",
        quantity: "2",
        unitCost: "15",
      },
      { wormSchema: false },
    ),
  );
  assert.ok(receipt.glTransaction?.id);
  const splits = await driver.query(
    "SELECT account_id, value_num, value_denom FROM splits WHERE tx_id = ? ORDER BY account_id",
    [receipt.glTransaction.id],
  );
  const accountIds = splits.map((row) => String(row.account_id));
  assert.ok(accountIds.includes(accounts.asset.id));
  assert.ok(accountIds.includes(accounts.offset.id));
  assert.equal(accountIds.includes(archived.id), false);
  assert.equal(accountIds.includes(placeholder.id), false);
});

test("REV-S1-005b: HTTP routes enforce inventory:adjust, MFA step-up, actor attribution and scope stripping", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "rbac.db");
  const seed = await openDriver({ engine: "sqlite", path: dbPath });
  const init = await initCoreBook(seed, {
    companyId: "http-co",
    legalName: "HTTP Remediation Co",
    bookName: "HTTP Remediation Book",
    baseCurrency: "USD",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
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
  const auth = await createAccountingAuth({ driver: seed });
  const register = async (email, role) => {
    const registered = await auth.register(email, "StrongPass1");
    await auth.assignRole({ companyId: "http-co", userId: registered.identity.id, role });
    return registered.identity.id;
  };
  const ownerId = await register("owner-http@example.test", "company_owner");
  await register("controller-http@example.test", "controller");
  await register("clerk-http@example.test", "ap_ar_clerk");
  await register("bookkeeper-http@example.test", "bookkeeper");
  const mfaControllerId = await register("mfa-controller-http@example.test", "controller");
  assert.ok(mfaControllerId);
  await seed.close();

  if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
    process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
  }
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
      if (body && typeof body === "object" && body.data?.csrfToken) {
        jar.csrf = body.data.csrfToken;
      }
      return { status: response.status, body };
    }
    return { request, jar };
  }

  async function login(email, password = "StrongPass1") {
    const client = makeClient();
    const session = await client.request("/api/session");
    if (session.body?.data?.csrfToken) client.jar.csrf = session.body.data.csrfToken;
    const response = await client.request("/api/auth/login", {
      method: "POST",
      body: { email, password },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    if (response.body?.data?.csrfToken) client.jar.csrf = response.body.data.csrfToken;
    return { client, response };
  }

  const owner = await login("owner-http@example.test");
  const enabled = await owner.client.request("/api/companies/http-co/modules", {
    method: "PATCH",
    body: { inventory: true },
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const locationRes = await owner.client.request("/api/inventory/locations", {
    method: "POST",
    body: { code: "HTTP-LOC", name: "HTTP Location", locationType: "warehouse" },
  });
  assert.equal(locationRes.status, 200, JSON.stringify(locationRes.body));
  const locationId = locationRes.body.data.location.id;
  const itemRes = await owner.client.request("/api/inventory/items", {
    method: "POST",
    body: {
      sku: "HTTP-SKU",
      name: "HTTP Item",
      itemType: "part",
      assetAccountId: asset.id,
      cogsAccountId: cogs.id,
    },
  });
  assert.equal(itemRes.status, 200, JSON.stringify(itemRes.body));
  const itemId = itemRes.body.data.item.id;

  // PATCH body companyId/bookId is ignored/stripped rather than escaping scope.
  const patchedLocation = await owner.client.request(`/api/inventory/locations/${locationId}`, {
    method: "PATCH",
    body: {
      companyId: "other-company",
      bookId: "other-book",
      name: "Renamed HTTP Location",
    },
  });
  assert.equal(patchedLocation.status, 200, JSON.stringify(patchedLocation.body));
  assert.equal(patchedLocation.body.data.location.companyId, "http-co");
  assert.equal(patchedLocation.body.data.location.name, "Renamed HTTP Location");

  // Receipt body.createdBy cannot spoof actor attribution.
  const receiptRes = await owner.client.request("/api/inventory/receipts", {
    method: "POST",
    body: {
      itemId,
      locationId,
      movementDate: "2026-12-10",
      quantity: "2",
      unitCost: "5",
      offsetAccountId: offset.id,
      createdBy: "spoof-receipt-actor",
    },
  });
  assert.equal(receiptRes.status, 200, JSON.stringify(receiptRes.body));
  assert.equal(receiptRes.body.data.movements[0].createdBy, ownerId);
  assert.notEqual(receiptRes.body.data.movements[0].createdBy, "spoof-receipt-actor");

  async function createCount(extra = {}) {
    const res = await owner.client.request("/api/inventory/counts", {
      method: "POST",
      body: {
        locationId,
        countDate: "2026-12-11",
        reason: "cycle_count",
        expenseAccountId: cogs.id,
        lines: [],
        ...extra,
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data.count;
  }
  async function approveCount(id, extra = {}) {
    const res = await owner.client.request(`/api/inventory/counts/${id}/approve`, {
      method: "POST",
      body: extra,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.data.count;
  }
  async function postCount(client, id) {
    return client.request(`/api/inventory/counts/${id}/post`, {
      method: "POST",
      body: {},
    });
  }

  // Body createdBy/approvedBy are ignored for authenticated routes.
  const spoofCount = await createCount({ createdBy: "spoof-count-creator" });
  assert.equal(spoofCount.createdBy, ownerId);
  const spoofApproved = await approveCount(spoofCount.id, { approvedBy: "spoof-approver" });
  assert.equal(spoofApproved.approvedBy, ownerId);
  const ownerPost = await postCount(owner.client, spoofCount.id);
  assert.equal(ownerPost.status, 200, JSON.stringify(ownerPost.body));
  assert.equal(ownerPost.body.data.count.status, "posted");

  // ap_ar_clerk and bookkeeper lack inventory:adjust -> 403.
  const clerk = await login("clerk-http@example.test");
  const clerkCount = await approveCount((await createCount()).id);
  const clerkDenied = await postCount(clerk.client, clerkCount.id);
  assert.equal(clerkDenied.status, 403, JSON.stringify(clerkDenied.body));
  assert.equal(clerkDenied.body.code, "E_AUTH_DENIED");

  const bookkeeper = await login("bookkeeper-http@example.test");
  const bookkeeperCount = await approveCount((await createCount()).id);
  const bookkeeperDenied = await postCount(bookkeeper.client, bookkeeperCount.id);
  assert.equal(bookkeeperDenied.status, 403, JSON.stringify(bookkeeperDenied.body));
  assert.equal(bookkeeperDenied.body.code, "E_AUTH_DENIED");

  // Controller can post approved counts.
  const controller = await login("controller-http@example.test");
  const controllerCount = await approveCount((await createCount()).id);
  const controllerPost = await postCount(controller.client, controllerCount.id);
  assert.equal(controllerPost.status, 200, JSON.stringify(controllerPost.body));
  assert.equal(controllerPost.body.data.count.status, "posted");

  // MFA-enabled controller: unverified session gets 401 E_MFA_REQUIRED; after
  // MFA verification the same approved count posts successfully.
  const mfaClient = await login("mfa-controller-http@example.test");
  const enroll = await mfaClient.client.request("/api/mfa/enroll", { method: "POST", body: {} });
  assert.equal(enroll.status, 200, JSON.stringify(enroll.body));
  const confirm = await mfaClient.client.request("/api/mfa/confirm", {
    method: "POST",
    body: { code: generateTotp(enroll.body.data.secret) },
  });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  const recoveryCode = enroll.body.data.recoveryCodes[0];
  assert.ok(recoveryCode);
  await mfaClient.client.request("/api/auth/logout", { method: "POST", body: {} });

  const pending = await login("mfa-controller-http@example.test");
  assert.equal(pending.response.body.data.mfaRequired, true);
  const mfaCount = await approveCount((await createCount()).id);
  const pendingDenied = await postCount(pending.client, mfaCount.id);
  assert.equal(pendingDenied.status, 401, JSON.stringify(pendingDenied.body));
  assert.equal(pendingDenied.body.code, "E_MFA_REQUIRED");

  const verified = await pending.client.request("/api/auth/mfa/verify", {
    method: "POST",
    body: { code: recoveryCode },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  if (verified.body?.data?.csrfToken) pending.client.jar.csrf = verified.body.data.csrfToken;
  const verifiedPost = await postCount(pending.client, mfaCount.id);
  assert.equal(verifiedPost.status, 200, JSON.stringify(verifiedPost.body));
  assert.equal(verifiedPost.body.data.count.status, "posted");
});

test("REV-S1-006: multi-line issueForInvoiceOrProject replays all lines cleanly and rejects altered/fewer/more lines", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "multiline-issue.db") });
  t.after(() => driver.close());
  const { scope, inventory, accounts } = await setup(driver, t);
  const loc = await makeLocation(driver, scope, inventory, "ML-LOC");
  const wacItem = await makeItem(driver, scope, inventory, accounts, { sku: "ML-WAC" });
  const serialItem = await makeItem(driver, scope, inventory, accounts, {
    sku: "ML-SERIAL",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  await receive(
    driver,
    scope,
    inventory,
    accounts,
    {
      itemId: wacItem.id,
      locationId: loc.id,
      movementDate: "2026-12-01",
      quantity: "10",
      unitCost: "5",
    },
    { idempotencyKey: "ml-wac-receipt" },
  );
  await receive(
    driver,
    scope,
    inventory,
    accounts,
    {
      itemId: serialItem.id,
      locationId: loc.id,
      movementDate: "2026-12-01",
      quantity: "2",
      unitCost: "20",
      serialNumbers: ["ML-SN-1", "ML-SN-2"],
    },
    { idempotencyKey: "ml-serial-receipt" },
  );
  const lines = [
    { itemId: wacItem.id, quantity: "2", memo: "wac line" },
    { itemId: serialItem.id, quantity: "1", serialNumbers: ["ML-SN-1"], memo: "serial line" },
  ];
  const issueInput = {
    locationId: loc.id,
    movementDate: "2026-12-10",
    memo: "multi-line issue",
    lines,
  };
  const runIssue = (input) =>
    exec(
      driver,
      scope,
      (ctx) => inventory.issueForInvoiceOrProject(ctx, input, { wormSchema: false }),
      { idempotencyKey: "ml-multi-issue" },
    );

  const first = await runIssue(issueInput);
  assert.equal(first.replayed, false);
  assert.equal(first.movements.length, 2);
  assert.equal(first.serials.length, 1);
  assert.equal(first.serials[0].status, "issued");
  assert.ok(wireEq(first.totalCost, "30"));
  assert.ok(first.glTransaction?.id);
  let wacStock = (await inventory.listStock({ ...scope, itemId: wacItem.id, locationId: loc.id }))[0];
  let serialStock = (await inventory.listStock({ ...scope, itemId: serialItem.id, locationId: loc.id }))[0];
  assert.ok(wireEq(wacStock.qtyOnHand, "8"));
  assert.ok(wireEq(wacStock.totalCost, "40"));
  assert.ok(wireEq(serialStock.qtyOnHand, "1"));
  assert.ok(wireEq(serialStock.totalCost, "20"));
  const txAfterFirst = await transactionCount(driver);
  const movementCountAfterFirst = await movementCountForPrefix(inventory, scope, "ml-multi-issue:stock-issue");
  assert.equal(movementCountAfterFirst, 2);

  const replay = await runIssue(issueInput);
  assert.equal(replay.replayed, true);
  assert.equal(replay.movements.length, 2);
  assert.equal(replay.serials.length, 1);
  assert.equal(replay.serials[0].status, "issued");
  assert.ok(wireEq(replay.totalCost, "30"));
  assert.equal(replay.glTransaction?.id, first.glTransaction?.id);
  assert.equal(await transactionCount(driver), txAfterFirst);
  assert.equal(
    await movementCountForPrefix(inventory, scope, "ml-multi-issue:stock-issue"),
    movementCountAfterFirst,
  );
  wacStock = (await inventory.listStock({ ...scope, itemId: wacItem.id, locationId: loc.id }))[0];
  serialStock = (await inventory.listStock({ ...scope, itemId: serialItem.id, locationId: loc.id }))[0];
  assert.ok(wireEq(wacStock.qtyOnHand, "8"));
  assert.ok(wireEq(wacStock.totalCost, "40"));
  assert.ok(wireEq(serialStock.qtyOnHand, "1"));
  assert.ok(wireEq(serialStock.totalCost, "20"));

  const altered = [
    { ...lines[0], quantity: "1" },
    lines[1],
  ];
  await expectConflict(runIssue({ ...issueInput, lines: altered }));
  await expectConflict(runIssue({ ...issueInput, lines: [lines[0]] }));
  await expectConflict(
    runIssue({
      ...issueInput,
      lines: [...lines, { itemId: wacItem.id, quantity: "1", memo: "extra line" }],
    }),
  );
  await expectConflict(runIssue({ ...issueInput, lines: [lines[1], lines[0]] }));

  assert.equal(await transactionCount(driver), txAfterFirst);
  assert.equal(
    await movementCountForPrefix(inventory, scope, "ml-multi-issue:stock-issue"),
    movementCountAfterFirst,
  );
  wacStock = (await inventory.listStock({ ...scope, itemId: wacItem.id, locationId: loc.id }))[0];
  serialStock = (await inventory.listStock({ ...scope, itemId: serialItem.id, locationId: loc.id }))[0];
  assert.ok(wireEq(wacStock.qtyOnHand, "8"));
  assert.ok(wireEq(wacStock.totalCost, "40"));
  assert.ok(wireEq(serialStock.qtyOnHand, "1"));
  assert.ok(wireEq(serialStock.totalCost, "20"));
});

test("REV-S1-006: returnStock filters by item_id when two items share a serial number", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "shared-serial.db") });
  t.after(() => driver.close());
  const { scope, inventory, accounts } = await setup(driver, t);
  const loc = await makeLocation(driver, scope, inventory, "SHARED-LOC");
  const itemA = await makeItem(driver, scope, inventory, accounts, {
    sku: "SHARED-A",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  const itemB = await makeItem(driver, scope, inventory, accounts, {
    sku: "SHARED-B",
    itemType: "equipment",
    costingMethod: "specific_id",
    trackSerials: true,
  });
  await receive(driver, scope, inventory, accounts, {
    itemId: itemA.id,
    locationId: loc.id,
    movementDate: "2026-12-01",
    quantity: "1",
    unitCost: "100",
    serialNumbers: ["SHARED-SN"],
  });
  await receive(driver, scope, inventory, accounts, {
    itemId: itemB.id,
    locationId: loc.id,
    movementDate: "2026-12-01",
    quantity: "1",
    unitCost: "200",
    serialNumbers: ["SHARED-SN"],
  });
  const serialsBefore = await inventory.listSerials({ ...scope, serialNumber: "SHARED-SN" });
  assert.equal(serialsBefore.length, 2);

  const returned = await exec(
    driver,
    scope,
    (ctx) =>
      inventory.returnStock(
        ctx,
        {
          serialNumber: "SHARED-SN",
          itemId: itemB.id,
          locationId: loc.id,
          movementDate: "2026-12-02",
          memo: "return item B serial",
        },
        { wormSchema: false },
      ),
    { idempotencyKey: "shared-serial-return-b" },
  );
  assert.equal(returned.serials?.[0]?.itemId, itemB.id);
  assert.equal(returned.serials?.[0]?.status, "returned");
  assert.ok(wireEq(returned.totalCost, "200"));

  const stockA = (await inventory.listStock({ ...scope, itemId: itemA.id, locationId: loc.id }))[0];
  const stockB = (await inventory.listStock({ ...scope, itemId: itemB.id, locationId: loc.id }))[0];
  assert.ok(wireEq(stockA.qtyOnHand, "1"));
  assert.ok(wireEq(stockA.totalCost, "100"));
  assert.ok(wireEq(stockB.qtyOnHand, "0"));
  assert.ok(wireEq(stockB.totalCost, "0"));
  const serialsAfter = await inventory.listSerials({ ...scope, itemId: itemA.id });
  assert.equal(serialsAfter[0].status, "in_stock");
  const serialBAfter = await inventory.listSerials({ ...scope, itemId: itemB.id });
  assert.equal(serialBAfter[0].status, "returned");
});
