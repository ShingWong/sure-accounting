// SPDX-License-Identifier: MIT
// SQLite / Turso / PostgreSQL parity for optional inventory DDL and store/GL
// operations. PostgreSQL runs when configured (engine-helpers convention).

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AccountingError,
  applySchema,
  createAccountingStore,
  initCoreBook,
} from "../../host-node/dist/index.js";
import { withEngine, REQUIRE_ALL } from "../../host-node/test/engine-helpers.mjs";
import {
  InventoryStore,
  buildInventoryValuationPayload,
  parseRat,
  runInventoryTransaction,
  wireRat,
} from "../dist/index.js";

function sameRat(left, right) {
  const a = parseRat(left, "left");
  const b = parseRat(right, "right");
  return a.num * b.denom === b.num * a.denom;
}

async function runInventoryParity(engine, t) {
  return withEngine(engine, t, async (driver) => {
    const companyId = `parity-${engine}`;
    const init = await initCoreBook(driver, {
      companyId,
      legalName: `Parity ${engine} Co`,
      bookName: `Parity ${engine} Book`,
      baseCurrency: "USD",
      modules: ["multi-company", "subledgers", "advanced-gl", "inventory"],
    });
    // DDL re-application is idempotent on every engine.
    await applySchema(driver, { modules: ["multi-company", "subledgers", "advanced-gl", "inventory"] });
    const store = createAccountingStore(driver);
    const inventory = new InventoryStore({ driver, accountingStore: store });
    const scope = { companyId, bookId: init.bookId };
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
    const cogs = await mk("5000", "COGS", "EXPENSE");
    const offset = await mk("2100", "Inventory Clearing", "LIABILITY");
    const run = (fn) =>
      runInventoryTransaction(
        driver,
        {
          companyId,
          bookId: init.bookId,
          actorId: "parity-tester",
          now: new Date("2026-12-26T12:00:00.000Z"),
        },
        fn,
      );
    const locA = await run((ctx) =>
      inventory.createLocation(ctx, { code: "A", name: "Location A", locationType: "warehouse" }),
    );
    const locB = await run((ctx) =>
      inventory.createLocation(ctx, { code: "B", name: "Location B", locationType: "store" }),
    );
    const item = await run((ctx) =>
      inventory.createItem(ctx, {
        sku: "PARITY-1",
        name: "Parity Item",
        itemType: "part",
        costingMethod: "wac",
        assetAccountId: asset.id,
        cogsAccountId: cogs.id,
      }),
    );
    const serialItem = await run((ctx) =>
      inventory.createItem(ctx, {
        sku: "PARITY-SER",
        name: "Parity Serial",
        itemType: "equipment",
        costingMethod: "specific_id",
        trackSerials: true,
        assetAccountId: asset.id,
        cogsAccountId: cogs.id,
      }),
    );
    await run((ctx, options) =>
      inventory.receiveStock(
        ctx,
        {
          itemId: item.id,
          locationId: locA.id,
          movementDate: "2026-12-01",
          quantity: "3",
          unitCost: "3.3333",
          offsetAccountId: offset.id,
        },
        options,
      ),
    );
    await run((ctx, options) =>
      inventory.receiveStock(
        ctx,
        {
          itemId: serialItem.id,
          locationId: locA.id,
          movementDate: "2026-12-01",
          quantity: "1",
          unitCost: "250",
          offsetAccountId: offset.id,
          serialNumbers: ["P-SN-1"],
        },
        options,
      ),
    );
    await run((ctx, options) =>
      inventory.transferStock(
        ctx,
        {
          itemId: item.id,
          fromLocationId: locA.id,
          toLocationId: locB.id,
          movementDate: "2026-12-02",
          quantity: "1",
        },
        options,
      ),
    );
    const issue = await run((ctx, options) =>
      inventory.issueStock(
        ctx,
        {
          itemId: item.id,
          locationId: locA.id,
          movementDate: "2026-12-03",
          quantity: "1",
        },
        options,
      ),
    );
    const count = await run((ctx) =>
      inventory.createCount(ctx, {
        locationId: locB.id,
        countDate: "2026-12-04",
        reason: "cycle_count",
        expenseAccountId: cogs.id,
        lines: [{ itemId: item.id, countedQty: "0" }],
      }),
    );
    await run((ctx) => inventory.approveCount(ctx, count.id));
    const posted = await run((ctx, options) => inventory.postInventoryCount(ctx, count.id, options));
    const stock = await inventory.listStock(scope);
    const movements = await inventory.listMovements(scope);
    const valuation = await buildInventoryValuationPayload(driver, { ...scope, asOf: null });
    const balances = await store.accountBalances(init.bookId, ["posted"], { companyId });
    const assetBalance = balances.find((row) => row.accountId === asset.id)?.value ?? { num: 0n, denom: 1n };
    const cogsBalance = balances.find((row) => row.accountId === cogs.id)?.value ?? { num: 0n, denom: 1n };
    return {
      engine,
      issueCost: wireRat(issue.totalCost),
      postedVariance: wireRat(posted.totalCost),
      stock: stock.map((row) => ({
        item: row.itemId === item.id ? "item" : "serial",
        location: row.locationId === locA.id ? "A" : "B",
        qty: wireRat(row.qtyOnHand),
        cost: wireRat(row.totalCost),
      })).sort((a, b) => `${a.item}:${a.location}`.localeCompare(`${b.item}:${b.location}`)),
      movementCount: movements.length,
      valuationTotal: valuation.totals.totalValue,
      valuationReconciled: valuation.totals.reconciled,
      assetBalance: wireRat(assetBalance),
      cogsBalance: wireRat(cogsBalance),
    };
  });
}

test("Stage 1 inventory SQLite/Turso/PostgreSQL parity: DDL, WAC/serial store, transfers, counts and valuation", async (t) => {
  const results = [];
  for (const engine of ["sqlite", "turso", "postgres"]) {
    const result = await runInventoryParity(engine, t);
    if (result) results.push(result);
  }
  if (REQUIRE_ALL) assert.equal(results.length, 3);
  assert.ok(results.some((result) => result.engine === "sqlite"));
  assert.ok(results.some((result) => result.engine === "turso"));
  for (const result of results) {
    assert.ok(sameRat(result.issueCost, "3.33"), `${result.engine} issue cost`);
    assert.equal(result.valuationReconciled, true, `${result.engine} valuation reconciliation`);
    assert.ok(sameRat(result.valuationTotal, result.assetBalance), `${result.engine} GL/valuation parity`);
    assert.ok(sameRat(result.cogsBalance, "6.6633"), `${result.engine} COGS balance`);
    const itemA = result.stock.find((row) => row.item === "item" && row.location === "A");
    const itemB = result.stock.find((row) => row.item === "item" && row.location === "B");
    const serialA = result.stock.find((row) => row.item === "serial" && row.location === "A");
    assert.ok(itemA && sameRat(itemA.qty, "1"));
    assert.ok(itemB && sameRat(itemB.qty, "0"));
    assert.ok(serialA && sameRat(serialA.cost, "250"));
    assert.equal(result.movementCount, 6);
  }
  if (results.length > 1) {
    const baseline = results[0];
    for (const result of results.slice(1)) {
      assert.deepEqual(
        {
          issueCost: result.issueCost,
          postedVariance: result.postedVariance,
          stock: result.stock,
          movementCount: result.movementCount,
          valuationTotal: result.valuationTotal,
          valuationReconciled: result.valuationReconciled,
          assetBalance: result.assetBalance,
          cogsBalance: result.cogsBalance,
        },
        {
          issueCost: baseline.issueCost,
          postedVariance: baseline.postedVariance,
          stock: baseline.stock,
          movementCount: baseline.movementCount,
          valuationTotal: baseline.valuationTotal,
          valuationReconciled: baseline.valuationReconciled,
          assetBalance: baseline.assetBalance,
          cogsBalance: baseline.cogsBalance,
        },
        `${result.engine} differed from ${baseline.engine}`,
      );
    }
  }
});
