// SPDX-License-Identifier: MIT
// Conditional optional HTTP routes for /api/inventory/*. The host mounts the
// package only through the generated optional registry and verifies the
// build/company module gate before dispatch; every route additionally checks
// RBAC and keeps all mutations inside one ExecutionContext transaction.

import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import {
  buildInventoryReportPayload,
  renderInventoryReport,
  resolveInventoryReportType,
} from "./documents.js";
import {
  InventoryStore,
  runInventoryTransaction,
  type InventoryAccountingStorePort,
  type InventoryExecutionContext,
  type InventoryMutationOptions,
} from "./store.js";
import { formatMoney, wireRat, ZERO, add, compare, parseRat } from "./rational.js";
import { ph, tableExists, engineOf, toBigInt, boolParam } from "./sql.js";

interface RouteScope {
  readonly companyId: string;
  readonly bookId: string;
  readonly roles: readonly string[];
}

interface RouteState {
  readonly driver: StoreDriver;
  readonly store: InventoryAccountingStorePort & {
    hasWormSchema?: () => Promise<boolean>;
    flushStrictWorm?: (companyId: string, bookId: string) => Promise<void>;
  };
  readonly authActive?: boolean;
  readonly auth?: {
    authorize(
      identity: unknown,
      action: string,
      context?: { companyId?: string; resource?: string; creatorId?: string },
    ): Promise<void>;
    isMfaEnabled?: (userId: string) => boolean;
    mfaRequirement?: (
      userId: string,
      companyId?: string,
    ) => Promise<{ required: boolean; reason?: string }>;
  } | null;
}

interface RouteSession {
  readonly token?: string;
  readonly identity?: { readonly id?: string; readonly roles?: readonly string[] } | null;
  readonly mfaVerified?: boolean;
}

interface RouteInnerContext {
  readonly session?: RouteSession | null;
  readonly authActive?: boolean;
}

export interface InventoryRouteContext {
  readonly method: string;
  readonly path: string;
  readonly url: URL;
  readonly scope: RouteScope;
  readonly companyModules: {
    readonly inventory: boolean;
    readonly payroll?: boolean;
    readonly projects?: boolean;
    readonly selfEmployedTax?: boolean;
  };
  readonly request: unknown;
  readonly response: unknown;
  readonly state: RouteState;
  readonly context?: RouteInnerContext;
  readonly [key: string]: unknown;
}

interface JsonResponse {
  writeHead(status: number, headers?: Record<string, string>): unknown;
  end(body?: string | Uint8Array): unknown;
  headersSent?: boolean;
}

function responseOf(context: InventoryRouteContext): JsonResponse {
  const res = context.response as JsonResponse | null;
  if (!res || typeof res.writeHead !== "function" || typeof res.end !== "function") {
    throw new AccountingError("E_CLI_FAILED", "inventory route requires a response object");
  }
  return res;
}

function wireJsonValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(wireJsonValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (
      typeof record.num === "bigint" &&
      typeof record.denom === "bigint"
    ) {
      return wireRat({ num: record.num, denom: record.denom });
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      if (child !== undefined) out[key] = wireJsonValue(child);
    }
    return out;
  }
  return value;
}

function sendJson(res: JsonResponse, status: number, data: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent) return;
  const body = JSON.stringify({ ok: true, data: wireJsonValue(data) });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function sendContent(
  res: JsonResponse,
  status: number,
  contentType: string,
  content: string,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(content);
}

function headerValue(request: unknown, name: string): string | undefined {
  const req = request as { headers?: Record<string, string | string[] | undefined> } | null;
  const raw = req?.headers?.[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === "string" ? raw : undefined;
}

async function readJsonBody(request: unknown): Promise<Record<string, unknown>> {
  const req = request as
    | (AsyncIterable<unknown> & { headers?: Record<string, string | string[] | undefined> })
    | null;
  if (!req || typeof (req as AsyncIterable<unknown>)[Symbol.asyncIterator] !== "function") {
    return {};
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > 2 * 1024 * 1024) {
      throw new AccountingError("E_CLI_ARGS", "request body exceeds 2 MiB");
    }
    chunks.push(buffer);
  }
  if (total === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new AccountingError(
      "E_CLI_ARGS",
      `invalid JSON body: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AccountingError("E_CLI_ARGS", "request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function bodyString(body: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function bodyValue(body: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (body[key] !== undefined) return body[key];
  }
  return undefined;
}

function withoutScopeFields(body: Record<string, unknown>): Record<string, unknown> {
  const { companyId: _companyId, bookId: _bookId, ...rest } = body;
  return rest;
}

function requireIdempotencyKey(context: InventoryRouteContext, body: Record<string, unknown>): string | undefined {
  const fromBody = bodyString(body, "idempotencyKey", "idempotency_key");
  if (fromBody) return fromBody;
  return (
    headerValue(context.request, "x-idempotency-key") ??
    headerValue(context.request, "idempotency-key") ??
    undefined
  );
}

async function requireInventoryPermission(
  context: InventoryRouteContext,
  action: string,
): Promise<void> {
  const state = context.state;
  if (!state.authActive) return;
  if (!state.auth || !context.context?.session) {
    throw new AccountingError("E_AUTH_UNAUTHENTICATED", "login is required");
  }
  const session = context.context.session;
  if (session.mfaVerified === false) {
    throw new AccountingError("E_MFA_REQUIRED", "MFA verification is required");
  }
  const userId = session.identity?.id;
  if (userId && state.auth.isMfaEnabled?.(userId) !== true) {
    const requirement = await state.auth.mfaRequirement?.(userId, context.scope.companyId);
    if (requirement?.required) {
      throw new AccountingError(
        "E_MFA_REQUIRED",
        requirement.reason ?? "MFA verification is required before this action",
      );
    }
  }
  await state.auth.authorize(session.identity ?? {}, action, { companyId: context.scope.companyId });
  if (action === "inventory:adjust") {
    if (userId && state.auth.isMfaEnabled?.(userId) === true && session.mfaVerified !== true) {
      throw new AccountingError("E_MFA_REQUIRED", "MFA step-up is required for inventory adjustments");
    }
  }
}

async function runMutation<T>(
  context: InventoryRouteContext,
  store: InventoryStore,
  action: string,
  body: Record<string, unknown>,
  fn: (
    ctx: InventoryExecutionContext,
    options: InventoryMutationOptions,
  ) => Promise<T>,
): Promise<T> {
  await requireInventoryPermission(context, action);
  const inner = context.context;
  const actorId =
    context.state.authActive && inner?.session?.identity?.id
      ? String(inner.session.identity.id)
      : null;
  const idempotencyKey = requireIdempotencyKey(context, body);
  const wormSchema =
    typeof context.state.store?.hasWormSchema === "function"
      ? await context.state.store.hasWormSchema().catch(() => false)
      : false;
  const result = await runInventoryTransaction(
    context.state.driver,
    {
      companyId: context.scope.companyId,
      bookId: context.scope.bookId,
      actorId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
    (ctx) => fn(ctx, { wormSchema }),
  );
  const gl = (result as { glTransaction?: { status?: string } | null } | null)?.glTransaction;
  if (
    gl?.status === "posting_pending_worm" &&
    typeof context.state.store?.flushStrictWorm === "function"
  ) {
    await context.state.store.flushStrictWorm(context.scope.companyId, context.scope.bookId);
  }
  return result;
}

function wireResult(result: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...result };
  if (result.totalCost && typeof result.totalCost === "object" && "num" in (result.totalCost as object)) {
    out.totalCost = wireRat(result.totalCost as never);
  }
  return out;
}

function compactQuery(url: URL, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = url.searchParams.get(key);
    if (value !== null && value !== "") out[key] = value;
  }
  return out;
}

export async function getInventoryPortfolioSummary(input: {
  readonly driver: StoreDriver;
  readonly companyId: string;
  readonly bookId: string;
}): Promise<Record<string, unknown> | null> {
  const { driver, companyId, bookId } = input;
  if (!driver || !companyId || !bookId) return null;
  if (!(await tableExists(driver, engineOf(driver), "inventory_stock", "inventory_stock"))) return null;
  const locationRows = await driver.query(
    `SELECT COUNT(*) AS n FROM inventory_locations WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND active = ${ph(driver, 3)}`,
    [companyId, bookId, boolParam(driver, true)],
  );
  const itemRows = await driver.query(
    `SELECT COUNT(*) AS n FROM inventory_items WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND active = ${ph(driver, 3)}`,
    [companyId, bookId, boolParam(driver, true)],
  );
  const stockRows = await driver.query(
    `SELECT s.total_cost_num, s.total_cost_denom, s.qty_on_hand_num, s.qty_on_hand_denom, s.qty_reserved_num, s.qty_reserved_denom, ` +
      `i.reorder_point_num, i.reorder_point_denom FROM inventory_stock s JOIN inventory_items i ON i.id = s.item_id ` +
      `WHERE s.company_id = ${ph(driver, 1)} AND s.book_id = ${ph(driver, 2)}`,
    [companyId, bookId],
  );
  let totalCost = ZERO;
  let lowStockCount = 0;
  for (const row of stockRows) {
    totalCost = add(
      totalCost,
      parseRat({ num: toBigInt(row.total_cost_num ?? 0), denom: toBigInt(row.total_cost_denom ?? 1) }, "totalCost"),
      "portfolio stock cost",
    );
    const qty = parseRat({ num: toBigInt(row.qty_on_hand_num ?? 0), denom: toBigInt(row.qty_on_hand_denom ?? 1) }, "qty");
    const reserved = parseRat({ num: toBigInt(row.qty_reserved_num ?? 0), denom: toBigInt(row.qty_reserved_denom ?? 1) }, "reserved");
    const available = add(qty, { num: -reserved.num, denom: reserved.denom }, "available");
    const point = parseRat(
      { num: toBigInt(row.reorder_point_num ?? 0), denom: toBigInt(row.reorder_point_denom ?? 1) },
      "reorderPoint",
    );
    if (compare(available, point) <= 0) lowStockCount += 1;
  }
  return {
    module: "inventory",
    companyId,
    bookId,
    locationCount: Number(locationRows[0]?.n ?? 0),
    itemCount: Number(itemRows[0]?.n ?? 0),
    totalInventoryCost: wireRat(totalCost),
    totalInventoryCostDisplay: formatMoney(totalCost),
    lowStockCount,
  };
}

async function handleInventoryRoute(context: InventoryRouteContext): Promise<boolean> {
  const path = String(context.path ?? "");
  if (!(path === "/api/inventory" || path.startsWith("/api/inventory/"))) return false;
  if (!context.companyModules || context.companyModules.inventory !== true) {
    throw new AccountingError("E_MODULE_DISABLED", "inventory module is not enabled for this company");
  }
  const method = String(context.method ?? "GET").toUpperCase();
  const url = context.url;
  const res = responseOf(context);
  const scope = context.scope;
  const store = new InventoryStore({
    driver: context.state.driver,
    accountingStore: context.state.store,
  });
  const readScope = { companyId: scope.companyId, bookId: scope.bookId };
  const segments = path.split("/").filter(Boolean);
  // /api/inventory/{resource}[/{id}[/{action}]]
  if (segments[0] !== "api" || segments[1] !== "inventory") return false;
  const resource = segments[2] ?? "";
  const id = segments[3] ? decodeURIComponent(segments[3]) : undefined;
  const action = segments[4] ?? undefined;

  if (resource === "locations") {
    if (!id) {
      if (method === "GET") {
        await requireInventoryPermission(context, "inventory:read");
        const activeRaw = url.searchParams.get("active");
        const active =
          activeRaw === null || activeRaw === ""
            ? undefined
            : activeRaw === "1" || activeRaw.toLowerCase() === "true"
              ? true
              : activeRaw === "0" || activeRaw.toLowerCase() === "false"
                ? false
                : undefined;
        const locations = await store.listLocations({
          ...readScope,
          ...(active !== undefined ? { active } : {}),
        });
        sendJson(res, 200, { locations, count: locations.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(context.request);
        const location = await runMutation(context, store, "inventory:manage", body, (ctx) =>
          store.createLocation(ctx, {
            ...(body.id !== undefined ? { id: String(body.id) } : {}),
            code: body.code as string,
            name: body.name as string,
            locationType: body.locationType as string,
            ...(body.costCenterId !== undefined ? { costCenterId: body.costCenterId as string | null } : {}),
            ...(body.active !== undefined ? { active: body.active as boolean } : {}),
          }),
        );
        sendJson(res, 200, { location });
        return true;
      }
    } else if (method === "GET") {
      await requireInventoryPermission(context, "inventory:read");
      const location = await store.getLocation({ ...readScope, id });
      sendJson(res, 200, { location });
      return true;
    } else if (method === "PATCH") {
      const body = await readJsonBody(context.request);
      const location = await runMutation(context, store, "inventory:manage", body, (ctx) =>
        store.updateLocation(ctx, {
          ...withoutScopeFields(body),
          id,
        } as never),
      );
      sendJson(res, 200, { location });
      return true;
    }
    return false;
  }

  if (resource === "items") {
    if (!id) {
      if (method === "GET") {
        await requireInventoryPermission(context, "inventory:read");
        const activeRaw = url.searchParams.get("active");
        const active =
          activeRaw === null || activeRaw === ""
            ? undefined
            : activeRaw === "1" || activeRaw.toLowerCase() === "true"
              ? true
              : activeRaw === "0" || activeRaw.toLowerCase() === "false"
                ? false
                : undefined;
        const items = await store.listItems({
          ...readScope,
          ...(active !== undefined ? { active } : {}),
          ...(url.searchParams.get("itemType") ? { itemType: url.searchParams.get("itemType")! } : {}),
        });
        sendJson(res, 200, { items, count: items.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(context.request);
        const item = await runMutation(context, store, "inventory:manage", body, (ctx) =>
          store.createItem(ctx, {
            ...(body.id !== undefined ? { id: String(body.id) } : {}),
            sku: body.sku as string,
            name: body.name as string,
            ...(body.description !== undefined ? { description: body.description as string | null } : {}),
            itemType: body.itemType as string,
            ...(body.uom !== undefined ? { uom: body.uom as string } : {}),
            ...(body.costingMethod !== undefined ? { costingMethod: body.costingMethod as string } : {}),
            ...(body.trackSerials !== undefined ? { trackSerials: body.trackSerials as boolean } : {}),
            ...(body.defaultCost !== undefined ? { defaultCost: body.defaultCost } : {}),
            ...(body.unitPrice !== undefined ? { unitPrice: body.unitPrice } : {}),
            ...(body.reorderPoint !== undefined ? { reorderPoint: body.reorderPoint } : {}),
            ...(body.reorderQty !== undefined ? { reorderQty: body.reorderQty } : {}),
            assetAccountId: body.assetAccountId as string,
            cogsAccountId: body.cogsAccountId as string,
            ...(body.revenueAccountId !== undefined ? { revenueAccountId: body.revenueAccountId as string | null } : {}),
            ...(body.preferredVendorId !== undefined ? { preferredVendorId: body.preferredVendorId as string | null } : {}),
            ...(body.active !== undefined ? { active: body.active as boolean } : {}),
          }),
        );
        sendJson(res, 200, { item });
        return true;
      }
    } else if (method === "GET") {
      await requireInventoryPermission(context, "inventory:read");
      const item = await store.getItem({ ...readScope, id });
      sendJson(res, 200, { item });
      return true;
    } else if (method === "PATCH") {
      const body = await readJsonBody(context.request);
      const item = await runMutation(context, store, "inventory:manage", body, (ctx) =>
        store.updateItem(ctx, {
          ...withoutScopeFields(body),
          id,
        } as never),
      );
      sendJson(res, 200, { item });
      return true;
    }
    return false;
  }

  if (resource === "stock" && !id) {
    if (method !== "GET") return false;
    await requireInventoryPermission(context, "inventory:read");
    const stock = await store.listStock({
      ...readScope,
      ...(url.searchParams.get("itemId") ? { itemId: url.searchParams.get("itemId")! } : {}),
      ...(url.searchParams.get("locationId") ? { locationId: url.searchParams.get("locationId")! } : {}),
    });
    sendJson(res, 200, { stock, rows: stock, count: stock.length });
    return true;
  }

  if (resource === "movements" && !id) {
    if (method !== "GET") return false;
    await requireInventoryPermission(context, "inventory:read");
    const movements = await store.listMovements({
      ...readScope,
      ...(url.searchParams.get("itemId") ? { itemId: url.searchParams.get("itemId")! } : {}),
      ...(url.searchParams.get("locationId") ? { locationId: url.searchParams.get("locationId")! } : {}),
      ...(url.searchParams.get("movementType") ? { movementType: url.searchParams.get("movementType")! } : {}),
      ...(url.searchParams.get("fromDate") ? { fromDate: url.searchParams.get("fromDate")! } : {}),
      ...(url.searchParams.get("toDate") ? { toDate: url.searchParams.get("toDate")! } : {}),
    });
    sendJson(res, 200, { movements, rows: movements, count: movements.length });
    return true;
  }

  if (resource === "serials" && !id) {
    if (method !== "GET") return false;
    await requireInventoryPermission(context, "inventory:read");
    const serials = await store.listSerials({
      ...readScope,
      ...(url.searchParams.get("itemId") ? { itemId: url.searchParams.get("itemId")! } : {}),
      ...(url.searchParams.get("locationId") ? { locationId: url.searchParams.get("locationId")! } : {}),
      ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
      ...(url.searchParams.get("serialNumber") ? { serialNumber: url.searchParams.get("serialNumber")! } : {}),
    });
    sendJson(res, 200, { serials, rows: serials, count: serials.length });
    return true;
  }

  if ((resource === "returns" && !id) || (resource === "serials" && id && action === "return")) {
    if (method !== "POST") return false;
    const body = await readJsonBody(context.request);
    const result = await runMutation(context, store, "inventory:manage", body, (ctx, options) =>
      store.returnStock(
        ctx,
        {
          ...(resource === "serials" && id ? { serialId: id } : {}),
          ...(body.serialId !== undefined ? { serialId: body.serialId as string | null } : {}),
          ...(body.serialNumber !== undefined ? { serialNumber: body.serialNumber as string | null } : {}),
          ...(body.itemId !== undefined ? { itemId: body.itemId as string | null } : {}),
          ...(body.locationId !== undefined ? { locationId: body.locationId as string | null } : {}),
          ...(body.movementDate !== undefined ? { movementDate: body.movementDate as string } : {}),
          ...(body.offsetAccountId !== undefined
            ? { offsetAccountId: body.offsetAccountId as string | null }
            : {}),
          ...(body.memo !== undefined ? { memo: body.memo as string | null } : {}),
        },
        options,
      ),
    );
    sendJson(res, 200, {
      return: wireResult(result as unknown as Record<string, unknown>),
      ...wireResult(result as unknown as Record<string, unknown>),
    });
    return true;
  }

  if (resource === "receipts" && !id) {
    if (method !== "POST") return false;
    const body = await readJsonBody(context.request);
    const result = await runMutation(context, store, "inventory:manage", body, (ctx, options) =>
      store.receiveStock(
        ctx,
        {
          ...(body.id !== undefined ? { id: String(body.id) } : {}),
          itemId: body.itemId as string,
          locationId: body.locationId as string,
          movementDate: (body.movementDate ?? body.date) as string,
          quantity: body.quantity,
          unitCost: body.unitCost,
          ...(body.offsetAccountId !== undefined
            ? { offsetAccountId: body.offsetAccountId as string | null }
            : body.offset_account_id !== undefined
              ? { offsetAccountId: body.offset_account_id as string | null }
              : {}),
          ...(body.serialNumbers !== undefined ? { serialNumbers: body.serialNumbers as never } : {}),
          ...(body.memo !== undefined ? { memo: body.memo as string | null } : {}),
          ...(body.createdBy !== undefined && !context.state.authActive
            ? { createdBy: body.createdBy as string | null }
            : {}),
        },
        options,
      ),
    );
    sendJson(res, 200, {
      receipt: wireResult(result as unknown as Record<string, unknown>),
      ...wireResult(result as unknown as Record<string, unknown>),
    });
    return true;
  }

  if (resource === "transfers" && !id) {
    if (method !== "POST") return false;
    const body = await readJsonBody(context.request);
    const result = await runMutation(context, store, "inventory:manage", body, (ctx, options) =>
      store.transferStock(
        ctx,
        {
          itemId: body.itemId as string,
          ...(body.fromLocationId !== undefined
            ? { fromLocationId: body.fromLocationId as string }
            : body.from_location_id !== undefined
              ? { fromLocationId: body.from_location_id as string }
              : {}),
          ...(body.toLocationId !== undefined
            ? { toLocationId: body.toLocationId as string }
            : body.to_location_id !== undefined
              ? { toLocationId: body.to_location_id as string }
              : {}),
          ...(body.locationId !== undefined ? { locationId: body.locationId as string } : {}),
          movementDate: (body.movementDate ?? body.date) as string,
          quantity: body.quantity,
          ...(body.serialId !== undefined
            ? { serialId: body.serialId as string | null }
            : body.serial_id !== undefined
              ? { serialId: body.serial_id as string | null }
              : {}),
          ...(body.serialNumber !== undefined
            ? { serialNumber: body.serialNumber as string | null }
            : body.serial_number !== undefined
              ? { serialNumber: body.serial_number as string | null }
              : {}),
          ...(body.memo !== undefined ? { memo: body.memo as string | null } : {}),
        },
        options,
      ),
    );
    sendJson(res, 200, {
      transfer: wireResult(result as unknown as Record<string, unknown>),
      ...wireResult(result as unknown as Record<string, unknown>),
    });
    return true;
  }

  if (resource === "issues" && !id) {
    if (method !== "POST") return false;
    const body = await readJsonBody(context.request);
    const result = await runMutation(context, store, "inventory:manage", body, (ctx, options) =>
      store.issueStock(
        ctx,
        {
          itemId: body.itemId as string,
          locationId: body.locationId as string,
          movementDate: (body.movementDate ?? body.date) as string,
          quantity: body.quantity,
          ...(body.serialId !== undefined
            ? { serialId: body.serialId as string | null }
            : body.serial_id !== undefined
              ? { serialId: body.serial_id as string | null }
              : {}),
          ...(body.serialIds !== undefined
            ? { serialIds: body.serialIds as readonly string[] | null }
            : body.serial_ids !== undefined
              ? { serialIds: body.serial_ids as readonly string[] | null }
              : {}),
          ...(body.serialNumbers !== undefined
            ? { serialNumbers: body.serialNumbers as never }
            : body.serial_numbers !== undefined
              ? { serialNumbers: body.serial_numbers as never }
              : {}),
          ...(body.jobId !== undefined
            ? { jobId: body.jobId as string | null }
            : body.job_id !== undefined
              ? { jobId: body.job_id as string | null }
              : {}),
          ...(body.costCenterId !== undefined
            ? { costCenterId: body.costCenterId as string | null }
            : body.cost_center_id !== undefined
              ? { costCenterId: body.cost_center_id as string | null }
              : {}),
          ...(body.sourceType !== undefined ? { sourceType: body.sourceType as string | null } : {}),
          ...(body.sourceId !== undefined ? { sourceId: body.sourceId as string | null } : {}),
          ...(body.invoiceId !== undefined ? { invoiceId: body.invoiceId as string | null } : {}),
          ...(body.proposalId !== undefined ? { proposalId: body.proposalId as string | null } : {}),
          ...(body.memo !== undefined ? { memo: body.memo as string | null } : {}),
        },
        options,
      ),
    );
    sendJson(res, 200, {
      issue: wireResult(result as unknown as Record<string, unknown>),
      ...wireResult(result as unknown as Record<string, unknown>),
    });
    return true;
  }

  if (resource === "counts") {
    if (!id) {
      if (method === "GET") {
        await requireInventoryPermission(context, "inventory:read");
        const counts = await store.listCounts({
          ...readScope,
          ...(url.searchParams.get("status") ? { status: url.searchParams.get("status")! } : {}),
          ...(url.searchParams.get("locationId") ? { locationId: url.searchParams.get("locationId")! } : {}),
        });
        sendJson(res, 200, { counts, count: counts.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(context.request);
        const count = await runMutation(context, store, "inventory:manage", body, (ctx) =>
          store.createCount(ctx, {
            ...(body.id !== undefined ? { id: String(body.id) } : {}),
            locationId: body.locationId as string,
            countDate: body.countDate as string,
            reason: body.reason as string,
            expenseAccountId: body.expenseAccountId as string,
            ...(body.memo !== undefined ? { memo: body.memo as string | null } : {}),
            ...(body.createdBy !== undefined && !context.state.authActive
              ? { createdBy: body.createdBy as string | null }
              : {}),
            ...(Array.isArray(body.lines) ? { lines: body.lines as never } : {}),
          }),
        );
        sendJson(res, 200, { count });
        return true;
      }
      return false;
    }
    if (!action) {
      if (method === "GET") {
        await requireInventoryPermission(context, "inventory:read");
        const count = await store.getCount({ ...readScope, id });
        sendJson(res, 200, { count });
        return true;
      }
      if (method === "PATCH") {
        const body = await readJsonBody(context.request);
        const count = await runMutation(context, store, "inventory:manage", body, (ctx) =>
          store.updateCount(ctx, { ...withoutScopeFields(body), id } as never),
        );
        sendJson(res, 200, { count });
        return true;
      }
      return false;
    }
    if (action === "approve" && method === "POST") {
      const body = await readJsonBody(context.request);
      const count = await runMutation(context, store, "inventory:manage", body, (ctx) =>
        store.approveCount(ctx, id, {
          ...(body.expectedVersion !== undefined ? { expectedVersion: Number(body.expectedVersion) } : {}),
          ...(body.approvedBy !== undefined && !context.state.authActive
            ? { approvedBy: body.approvedBy as string | null }
            : {}),
        }),
      );
      sendJson(res, 200, { count });
      return true;
    }
    if (action === "post" && method === "POST") {
      const body = await readJsonBody(context.request);
      const result = await runMutation(context, store, "inventory:adjust", body, (ctx, options) =>
        store.postInventoryCount(ctx, id, options),
      );
      const wired = wireResult(result as unknown as Record<string, unknown>);
      sendJson(res, 200, {
        ...wired,
        count: result.count,
        movements: result.movements,
        glTransaction: result.glTransaction,
        totalCost: result.totalCost ? wireRat(result.totalCost) : undefined,
        replayed: result.replayed,
      });
      return true;
    }
    if (action === "void" && method === "POST") {
      const body = await readJsonBody(context.request);
      const count = await runMutation(context, store, "inventory:manage", body, (ctx) =>
        store.voidCount(ctx, id, {
          ...(body.expectedVersion !== undefined ? { expectedVersion: Number(body.expectedVersion) } : {}),
        }),
      );
      sendJson(res, 200, { count });
      return true;
    }
    return false;
  }

  if (resource === "reports" && id && !action) {
    if (method !== "GET") return false;
    await requireInventoryPermission(context, "inventory:read");
    const reportType = resolveInventoryReportType(id);
    if (!reportType) {
      throw new AccountingError("E_CLI_ARGS", `unknown inventory report type "${id}"`);
    }
    const format = (url.searchParams.get("format") ?? "json").toLowerCase();
    if (format !== "html" && format !== "json" && format !== "csv") {
      throw new AccountingError("E_CLI_ARGS", "format must be html, json or csv");
    }
    const params: Record<string, unknown> = {
      ...compactQuery(url, [
        "asOf",
        "as_of",
        "assetAccountId",
        "locationId",
        "itemId",
        "status",
        "generatedAt",
        "title",
      ]),
    };
    if (typeof params.as_of === "string" && params.asOf === undefined) params.asOf = params.as_of;
    const payload = await buildInventoryReportPayload(
      context.state.driver,
      reportType,
      { companyId: scope.companyId, bookId: scope.bookId },
      params,
    );
    const artifact = renderInventoryReport(payload, { format });
    const downloadRaw = (url.searchParams.get("download") ?? "").toLowerCase();
    if (downloadRaw !== "" && !["0", "1", "true", "false"].includes(downloadRaw)) {
      throw new AccountingError("E_CLI_ARGS", "download must be true or false");
    }
    const download = downloadRaw === "1" || downloadRaw === "true";
    if (format === "json" && !download) {
      sendJson(res, 200, artifact.jsonData ?? payload);
      return true;
    }
    const stamp = artifact.generatedAt.slice(0, 10);
    sendContent(
      res,
      200,
      format === "html"
        ? "text/html; charset=utf-8"
        : format === "csv"
          ? "text/csv; charset=utf-8"
          : "application/json; charset=utf-8",
      artifact.content,
      {
        "content-disposition": `${download ? "attachment" : "inline"}; filename="${reportType}-${stamp}.${format}"`,
        "x-sure-report-type": reportType,
        "x-sure-report-sha256": artifact.contentSha256,
        "x-sure-report-sheets": String(artifact.sheetCount),
        "x-sure-report-guards": String(artifact.guards.length),
        ...(format === "html"
          ? {
              "content-security-policy":
                "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
              "x-frame-options": "DENY",
              "referrer-policy": "no-referrer",
            }
          : {}),
      },
    );
    return true;
  }

  return false;
}

export async function handleOptionalApiRoute(context: Record<string, unknown>): Promise<boolean> {
  return handleInventoryRoute(context as unknown as InventoryRouteContext);
}

export const inventoryRouteSegments = (path: string): string[] =>
  path.split("/").filter(Boolean);
