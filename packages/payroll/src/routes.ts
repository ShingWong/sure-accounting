// SPDX-License-Identifier: MIT
// Conditional optional HTTP routes for /api/payroll/*. Host mounts this via
// the generated optional registry after build/company module gating; every
// route additionally enforces RBAC, MFA step-up and actor attribution.

import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import {
  PayrollStore,
  getSelfEmployedSummary,
  runPayrollTransaction,
  type PayrollAccountingStorePort,
  type PayrollExecutionContext,
  type PayrollMutationOptions,
} from "./store.js";
import {
  buildPayrollRegisterPayload,
  buildPayrollStubPayload,
  buildPayrollTaxSummaryPayload,
  buildSelfEmployedTaxPayload,
  renderOptionalPayrollReport,
  renderPayrollReport,
  resolvePayrollReportType,
} from "./documents.js";
import { wireRat } from "./rational.js";
import { defaultSupportedTaxYear } from "./tax-tables.js";

interface RouteScope {
  readonly companyId: string;
  readonly bookId: string;
  readonly roles: readonly string[];
}

interface RouteState {
  readonly driver: StoreDriver;
  readonly store: PayrollAccountingStorePort & {
    hasWormSchema?: () => Promise<boolean>;
    flushStrictWorm?: (companyId: string, bookId: string) => Promise<void>;
  };
  readonly authActive?: boolean;
  readonly auth?: {
    authorize(
      identity: unknown,
      action: string,
      context?: { companyId?: string; creatorId?: string; resource?: string },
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

export interface PayrollRouteContext {
  readonly method: string;
  readonly path: string;
  readonly url: URL;
  readonly scope: RouteScope;
  readonly companyModules: {
    readonly inventory?: boolean;
    readonly payroll: boolean;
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

function wireJsonValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(wireJsonValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.num === "bigint" && typeof record.denom === "bigint") {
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

function responseOf(context: PayrollRouteContext): JsonResponse {
  const res = context.response as JsonResponse | null;
  if (!res || typeof res.writeHead !== "function" || typeof res.end !== "function") {
    throw new AccountingError("E_CLI_FAILED", "payroll route requires a response object");
  }
  return res;
}

function sendJson(
  res: JsonResponse,
  status: number,
  data: unknown,
  extraHeaders: Record<string, string> = {},
): void {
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

function withoutScopeFields(body: Record<string, unknown>): Record<string, unknown> {
  const { companyId: _companyId, bookId: _bookId, ...rest } = body;
  return rest;
}

function bodyIdempotencyKey(context: PayrollRouteContext, body: Record<string, unknown>): string | undefined {
  const fromBody = body.idempotencyKey ?? body.idempotency_key;
  if (typeof fromBody === "string" && fromBody.trim()) return fromBody.trim();
  const header =
    headerValue(context.request, "x-idempotency-key") ??
    headerValue(context.request, "idempotency-key");
  return typeof header === "string" && header.trim() ? header.trim() : undefined;
}

const MFA_STEP_UP_ACTIONS = new Set([
  "payroll:approve",
  "payroll:post",
  "payroll:export",
]);

async function requirePayrollPermission(
  context: PayrollRouteContext,
  action: string,
  options: { readonly bypassCreatorRule?: boolean; readonly creatorId?: string } = {},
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
  await state.auth.authorize(session.identity ?? {}, action, {
    companyId: context.scope.companyId,
    ...(options.bypassCreatorRule
      ? { creatorId: "__payroll_sod_checked_in_store__" }
      : options.creatorId !== undefined
        ? { creatorId: options.creatorId }
        : {}),
  });
  if (MFA_STEP_UP_ACTIONS.has(action) && userId && state.auth.isMfaEnabled?.(userId) === true) {
    if (session.mfaVerified !== true) {
      throw new AccountingError("E_MFA_REQUIRED", "MFA step-up is required for this payroll action");
    }
  }
}

function parseExpectedVersion(body: Record<string, unknown>): number | undefined {
  if (body.expectedVersion === undefined || body.expectedVersion === null) return undefined;
  const value = Number(body.expectedVersion);
  if (!Number.isInteger(value) || value < 0) {
    throw new AccountingError("E_CLI_ARGS", "expectedVersion must be a non-negative integer");
  }
  return value;
}

async function runMutation<T>(
  context: PayrollRouteContext,
  store: PayrollStore,
  actions: string | readonly string[],
  body: Record<string, unknown>,
  fn: (
    ctx: PayrollExecutionContext,
    options: PayrollMutationOptions,
  ) => Promise<T>,
): Promise<T> {
  const actionList = typeof actions === "string" ? [actions] : actions;
  for (const action of actionList) {
    const bypass = action === "payroll:approve" || action === "payroll:post";
    await requirePayrollPermission(context, action, { bypassCreatorRule: bypass });
  }
  const inner = context.context;
  const actorId =
    context.state.authActive && inner?.session?.identity?.id
      ? String(inner.session.identity.id)
      : null;
  const idempotencyKey = bodyIdempotencyKey(context, body);
  const wormSchema =
    typeof context.state.store?.hasWormSchema === "function"
      ? await context.state.store.hasWormSchema().catch(() => false)
      : false;
  const options: PayrollMutationOptions = {
    wormSchema,
    actorRoles: context.scope.roles,
    demoSingleUserOverride: body.demoSingleUserOverride === true,
    confirmPostExportReversal: body.confirmPostExportReversal === true,
    ...(parseExpectedVersion(body) !== undefined
      ? { expectedVersion: parseExpectedVersion(body)! }
      : {}),
  };
  const result = await runPayrollTransaction(
    context.state.driver,
    {
      companyId: context.scope.companyId,
      bookId: context.scope.bookId,
      actorId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
    (ctx) => fn(ctx, options),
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

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new AccountingError("E_CLI_ARGS", "invalid path segment encoding");
  }
}

export async function handleOptionalApiRoute(context: Record<string, unknown>): Promise<boolean> {
  const route = context as unknown as PayrollRouteContext;
  const path = String(route.path ?? "");
  if (!(path === "/api/payroll" || path.startsWith("/api/payroll/"))) return false;
  const selfEmployedOnlyPath =
    path === "/api/payroll/self-employed-summary" ||
    path === "/api/payroll/reports/self-employed-tax" ||
    path === "/api/payroll/reports/self-employed-summary";
  const modules = route.companyModules;
  if (selfEmployedOnlyPath) {
    if (modules?.selfEmployedTax !== true && modules?.payroll !== true) {
      throw new AccountingError(
        "E_MODULE_DISABLED",
        "payroll/self-employed tax module is not enabled for this company",
      );
    }
  } else if (modules?.payroll !== true) {
    throw new AccountingError("E_MODULE_DISABLED", "payroll module is not enabled for this company");
  }
  const method = String(route.method ?? "GET").toUpperCase();
  const url = route.url;
  const res = responseOf(route);
  const scope = route.scope;
  const driver = route.state.driver;
  const store = new PayrollStore({
    driver,
    accountingStore: route.state.store,
  });
  const readScope = { companyId: scope.companyId, bookId: scope.bookId };
  const segments = path.split("/").filter(Boolean).map(decodeSegment);
  if (segments[0] !== "api" || segments[1] !== "payroll") return false;
  const resource = segments[2] ?? "";
  const id = segments[3];
  const action = segments[4];
  const subId = segments[5];

  // ------------------------------------------------ self-employed summary
  if (resource === "self-employed-summary" && !id) {
    if (method !== "GET") return false;
    await requirePayrollPermission(route, "payroll:read");
    const taxYear = Number(
      url.searchParams.get("taxYear") ??
        url.searchParams.get("tax_year") ??
        String(defaultSupportedTaxYear()),
    );
    const filingStatus = url.searchParams.get("filingStatus") ?? url.searchParams.get("filing_status") ?? "single";
    const summary = await getSelfEmployedSummary(driver, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      taxYear,
      filingStatus,
    });
    sendJson(res, 200, { summary, ...(wireJsonValue(summary) as Record<string, unknown>) });
    return true;
  }

  // ------------------------------------------------------------ locations
  if (resource === "locations") {
    if (!id) {
      if (method === "GET") {
        await requirePayrollPermission(route, "payroll:read");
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
        const body = await readJsonBody(route.request);
        const location = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
          store.createLocation(ctx, body as never),
        );
        sendJson(res, 200, { location });
        return true;
      }
      return false;
    }
    if (method === "GET") {
      await requirePayrollPermission(route, "payroll:read");
      const location = await store.getLocation({ ...readScope, id });
      sendJson(res, 200, { location });
      return true;
    }
    if (method === "PATCH") {
      const body = await readJsonBody(route.request);
      const location = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
        store.updateLocation(ctx, { ...withoutScopeFields(body), id } as never),
      );
      sendJson(res, 200, { location });
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------ employees
  if (resource === "employees") {
    if (!id) {
      if (method === "GET") {
        await requirePayrollPermission(route, "payroll:read");
        const status = url.searchParams.get("status") ?? undefined;
        const employeeList = await store.listEmployees({
          ...readScope,
          ...(status ? { status } : {}),
          ...(url.searchParams.get("locationId") ? { locationId: url.searchParams.get("locationId")! } : {}),
        });
        sendJson(res, 200, { employees: employeeList, count: employeeList.length });
        return true;
      }
      if (method === "POST") {
        await requirePayrollPermission(route, "payroll:prepare");
        const body = await readJsonBody(route.request);
        const hasPii = [
          "ssn",
          "ssnPlain",
          "ssn_plain",
          "bankRouting",
          "bankRoutingNumber",
          "bank_routing",
          "bankAccount",
          "bankAccountNumber",
          "bank_account",
        ].some((key) => Object.prototype.hasOwnProperty.call(body, key));
        if (hasPii) await requirePayrollPermission(route, "payroll:pii:write");
        const employee = await runMutation(route, store, [], body, (ctx) =>
          store.createEmployee(ctx, body as never),
        );
        sendJson(res, 200, { employee });
        return true;
      }
      return false;
    }
    if (!action) {
      if (method === "GET") {
        await requirePayrollPermission(route, "payroll:read");
        const employee = await store.getEmployee({ ...readScope, id });
        sendJson(res, 200, { employee });
        return true;
      }
      if (method === "PATCH") {
        await requirePayrollPermission(route, "payroll:prepare");
        const body = await readJsonBody(route.request);
        const hasPii = [
          "ssn",
          "ssnPlain",
          "ssn_plain",
          "bankRouting",
          "bankRoutingNumber",
          "bank_routing",
          "bankAccount",
          "bankAccountNumber",
          "bank_account",
        ].some((key) => Object.prototype.hasOwnProperty.call(body, key));
        if (hasPii) await requirePayrollPermission(route, "payroll:pii:write");
        const employee = await runMutation(route, store, [], body, (ctx) =>
          store.updateEmployee(ctx, { ...withoutScopeFields(body), id } as never),
        );
        sendJson(res, 200, { employee });
        return true;
      }
      if (method === "DELETE") {
        const body = await readJsonBody(route.request);
        const deleted = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
          store.deleteEmployee(ctx, id),
        );
        sendJson(res, 200, deleted);
        return true;
      }
      return false;
    }
    if (action === "terminate" && method === "POST") {
      const body = await readJsonBody(route.request);
      const employee = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
        store.terminateEmployee(ctx, id, {
          ...(body.terminationDate !== undefined ? { terminationDate: body.terminationDate as string | null } : {}),
          ...(parseExpectedVersion(body) !== undefined ? { expectedVersion: parseExpectedVersion(body)! } : {}),
        }),
      );
      sendJson(res, 200, { employee });
      return true;
    }
    if (action === "deductions") {
      if (method === "GET") {
        await requirePayrollPermission(route, "payroll:read");
        const deductions = await store.listEmployeeDeductions({ ...readScope, employeeId: id });
        sendJson(res, 200, { deductions, count: deductions.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(route.request);
        const deduction = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
          store.createEmployeeDeduction(ctx, { ...body, employeeId: id } as never),
        );
        sendJson(res, 200, { deduction });
        return true;
      }
      if (method === "PATCH" && subId) {
        const body = await readJsonBody(route.request);
        const deduction = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
          store.updateEmployeeDeduction(ctx, { ...withoutScopeFields(body), id: subId } as never),
        );
        sendJson(res, 200, { deduction });
        return true;
      }
      if (method === "DELETE" && subId) {
        const body = await readJsonBody(route.request);
        const deleted = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
          store.deleteEmployeeDeduction(ctx, subId),
        );
        sendJson(res, 200, deleted);
        return true;
      }
    }
    return false;
  }

  if (resource === "employee-deductions" && !id) {
    if (method === "GET") {
      await requirePayrollPermission(route, "payroll:read");
      const employeeId = url.searchParams.get("employeeId") ?? url.searchParams.get("employee_id") ?? undefined;
      const deductions = await store.listEmployeeDeductions({
        ...readScope,
        ...(employeeId ? { employeeId } : {}),
      });
      sendJson(res, 200, { deductions, count: deductions.length });
      return true;
    }
    if (method === "POST") {
      await requirePayrollPermission(route, "payroll:prepare");
      const body = await readJsonBody(route.request);
      const deduction = await runMutation(route, store, [], body, (ctx) =>
        store.createEmployeeDeduction(ctx, body as never),
      );
      sendJson(res, 200, { deduction });
      return true;
    }
    return false;
  }
  if (resource === "employee-deductions" && id) {
    if (method === "PATCH") {
      const body = await readJsonBody(route.request);
      const deduction = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
        store.updateEmployeeDeduction(ctx, { ...withoutScopeFields(body), id } as never),
      );
      sendJson(res, 200, { deduction });
      return true;
    }
    if (method === "DELETE") {
      const body = await readJsonBody(route.request);
      const deleted = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
        store.deleteEmployeeDeduction(ctx, id),
      );
      sendJson(res, 200, deleted);
      return true;
    }
    return false;
  }

  // ------------------------------------------------------ deduction plans
  if (resource === "deduction-plans") {
    if (!id) {
      if (method === "GET") {
        await requirePayrollPermission(route, "payroll:read");
        const plans = await store.listDeductionPlans(readScope);
        sendJson(res, 200, { plans, count: plans.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(route.request);
        const plan = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
          store.createDeductionPlan(ctx, body as never),
        );
        sendJson(res, 200, { plan });
        return true;
      }
      return false;
    }
    if (method === "GET") {
      await requirePayrollPermission(route, "payroll:read");
      const plan = await store.getDeductionPlan({ ...readScope, id });
      sendJson(res, 200, { plan });
      return true;
    }
    if (method === "PATCH") {
      const body = await readJsonBody(route.request);
      const plan = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
        store.updateDeductionPlan(ctx, { ...withoutScopeFields(body), id } as never),
      );
      sendJson(res, 200, { plan });
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------ schedules
  if (resource === "schedules") {
    if (!id) {
      if (method === "GET") {
        await requirePayrollPermission(route, "payroll:read");
        const schedules = await store.listSchedules(readScope);
        sendJson(res, 200, { schedules, count: schedules.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(route.request);
        const schedule = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
          store.createSchedule(ctx, body as never),
        );
        sendJson(res, 200, { schedule });
        return true;
      }
      return false;
    }
    if (method === "GET") {
      await requirePayrollPermission(route, "payroll:read");
      const schedule = await store.getSchedule({ ...readScope, id });
      sendJson(res, 200, { schedule });
      return true;
    }
    if (method === "PATCH") {
      const body = await readJsonBody(route.request);
      const schedule = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
        store.updateSchedule(ctx, { ...withoutScopeFields(body), id } as never),
      );
      sendJson(res, 200, { schedule });
      return true;
    }
    return false;
  }

  // ----------------------------------------------------------------- runs
  if (resource === "runs") {
    if (!id) {
      if (method === "GET") {
        await requirePayrollPermission(route, "payroll:read");
        const accountingStatus = url.searchParams.get("accountingStatus") ?? url.searchParams.get("accounting_status") ?? undefined;
        const paymentStatus = url.searchParams.get("paymentStatus") ?? url.searchParams.get("payment_status") ?? undefined;
        const taxYearRaw = url.searchParams.get("taxYear") ?? url.searchParams.get("tax_year");
        const runs = await store.listRuns({
          ...readScope,
          ...(accountingStatus ? { accountingStatus } : {}),
          ...(paymentStatus ? { paymentStatus } : {}),
          ...(taxYearRaw ? { taxYear: Number(taxYearRaw) } : {}),
        });
        sendJson(res, 200, { runs, count: runs.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(route.request);
        const run = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
          store.createRun(ctx, body as never),
        );
        sendJson(res, 200, { run });
        return true;
      }
      return false;
    }
    if (!action) {
      if (method === "GET") {
        await requirePayrollPermission(route, "payroll:read");
        const run = await store.getRun({ ...readScope, id });
        sendJson(res, 200, { run });
        return true;
      }
      if (method === "PATCH") {
        const body = await readJsonBody(route.request);
        const run = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
          store.updateRun(ctx, { ...withoutScopeFields(body), id } as never),
        );
        sendJson(res, 200, { run });
        return true;
      }
      return false;
    }
    if (action === "lines" && method === "PATCH") {
      const body = await readJsonBody(route.request);
      const lines = Array.isArray(body.lines) ? body.lines : [];
      const run = await runMutation(route, store, "payroll:prepare", body, (ctx) =>
        store.updateRunLines(ctx, id, lines as never, {
          ...(parseExpectedVersion(body) !== undefined ? { expectedVersion: parseExpectedVersion(body)! } : {}),
        }),
      );
      sendJson(res, 200, { run });
      return true;
    }
    if (action === "cancel" && method === "POST") {
      const body = await readJsonBody(route.request);
      const run = await runMutation(route, store, "payroll:prepare", body, (ctx, options) =>
        store.cancelRun(ctx, id, options),
      );
      sendJson(res, 200, { run });
      return true;
    }
    if ((action === "calculate" || action === "recalculate") && method === "POST") {
      const body = await readJsonBody(route.request);
      const run = await runMutation(route, store, "payroll:prepare", body, (ctx, options) =>
        store.calculateRun(ctx, id, options),
      );
      sendJson(res, 200, { run });
      return true;
    }
    if (action === "approve" && method === "POST") {
      const body = await readJsonBody(route.request);
      const run = await runMutation(route, store, "payroll:approve", body, (ctx, options) =>
        store.approveRun(ctx, id, options),
      );
      sendJson(res, 200, { run });
      return true;
    }
    if (action === "post" && method === "POST") {
      const body = await readJsonBody(route.request);
      const result = await runMutation(route, store, "payroll:post", body, (ctx, options) =>
        store.postRun(ctx, id, options),
      );
      sendJson(res, 200, result);
      return true;
    }
    if (action === "reverse" && method === "POST") {
      const body = await readJsonBody(route.request);
      const result = await runMutation(route, store, "payroll:post", body, (ctx, options) =>
        store.reverseRun(ctx, id, options),
      );
      sendJson(res, 200, result);
      return true;
    }
    if ((action === "payment-status" || action === "payment_status") && (method === "POST" || method === "PATCH")) {
      const body = await readJsonBody(route.request);
      const status = String(body.status ?? body.paymentStatus ?? body.payment_status ?? "");
      const run = await runMutation(route, store, "payroll:post", body, (ctx, options) =>
        store.setPaymentStatus(ctx, id, status, options),
      );
      sendJson(res, 200, { run });
      return true;
    }
    if ((action === "register" || action === "nacha") && method === "GET") {
      if (action === "nacha") {
        const body = {} as Record<string, unknown>;
        const result = await runMutation(route, store, "payroll:export", body, (ctx, options) =>
          store.exportRunNacha(ctx, id, options),
        );
        sendContent(res, 200, result.contentType, result.content, {
          "content-disposition": `attachment; filename="${result.filename}"`,
          "x-sure-report-sha256": result.sha256,
          "x-sure-payroll-nacha-mode": result.mode,
        });
        return true;
      }
      await requirePayrollPermission(route, "payroll:read");
      const format = (url.searchParams.get("format") ?? "html").toLowerCase();
      const downloadRaw = (url.searchParams.get("download") ?? "").toLowerCase();
      if (downloadRaw !== "" && !["0", "1", "true", "false"].includes(downloadRaw)) {
        throw new AccountingError("E_CLI_ARGS", "download must be true or false");
      }
      const download = downloadRaw === "1" || downloadRaw === "true";
      const payload = await buildPayrollRegisterPayload(driver, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        runId: id,
        ...(url.searchParams.get("generatedAt") ? { generatedAt: url.searchParams.get("generatedAt")! } : {}),
        ...(url.searchParams.get("title") ? { title: url.searchParams.get("title")! } : {}),
      });
      const artifact = renderPayrollReport(payload, { format });
      if (format === "json" && !download) {
        sendJson(res, 200, artifact.jsonData);
      } else {
        sendContent(
          res,
          200,
          format === "html" ? "text/html; charset=utf-8" : format === "json" ? "application/json; charset=utf-8" : "text/csv; charset=utf-8",
          artifact.content,
          {
            "content-disposition": `${download ? "attachment" : "inline"}; filename="${id}-register.${format}"`,
            "x-sure-report-sha256": artifact.contentSha256,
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
      }
      return true;
    }
    if ((action === "stubs" || action === "stub") && subId && method === "GET") {
      await requirePayrollPermission(route, "payroll:read");
      const format = (url.searchParams.get("format") ?? "html").toLowerCase();
      const downloadRaw = (url.searchParams.get("download") ?? "").toLowerCase();
      if (downloadRaw !== "" && !["0", "1", "true", "false"].includes(downloadRaw)) {
        throw new AccountingError("E_CLI_ARGS", "download must be true or false");
      }
      const download = downloadRaw === "1" || downloadRaw === "true";
      const payload = await buildPayrollStubPayload(driver, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        runId: id,
        employeeId: subId,
        ...(url.searchParams.get("generatedAt") ? { generatedAt: url.searchParams.get("generatedAt")! } : {}),
        ...(url.searchParams.get("title") ? { title: url.searchParams.get("title")! } : {}),
      });
      const artifact = renderPayrollReport(payload, { format });
      if (format === "json" && !download) sendJson(res, 200, artifact.jsonData);
      else
        sendContent(
          res,
          200,
          format === "html" ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
          artifact.content,
          {
          "content-disposition": `${download ? "attachment" : "inline"}; filename="${id}-${subId}-stub.${format}"`,
          "x-sure-report-sha256": artifact.contentSha256,
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
          "x-frame-options": "DENY",
          "referrer-policy": "no-referrer",
        });
      return true;
    }
    return false;
  }

  // -------------------------------------------------------------- reports
  if (resource === "reports" && id) {
    if (method !== "GET") return false;
    await requirePayrollPermission(route, "payroll:read");
    const resolved = resolvePayrollReportType(id);
    if (!resolved) throw new AccountingError("E_CLI_ARGS", `unknown payroll report type "${id}"`);
    const format = (url.searchParams.get("format") ?? "json").toLowerCase();
    const downloadRaw = (url.searchParams.get("download") ?? "").toLowerCase();
    if (downloadRaw !== "" && !["0", "1", "true", "false"].includes(downloadRaw)) {
      throw new AccountingError("E_CLI_ARGS", "download must be true or false");
    }
    const download = downloadRaw === "1" || downloadRaw === "true";
    const queryParams: Record<string, unknown> = Object.fromEntries(url.searchParams.entries());
    const artifact = await renderOptionalPayrollReport(id, queryParams, {
      companyId: scope.companyId,
      bookId: scope.bookId,
      driver,
      format,
      params: queryParams,
    });
    if (!artifact) throw new AccountingError("E_CLI_ARGS", `unknown payroll report type "${id}"`);
    if (format === "json" && !download) {
      sendJson(res, 200, artifact.jsonData ?? artifact);
    } else {
      sendContent(res, 200, artifact.contentType, artifact.content, {
        "content-disposition": `${download ? "attachment" : "inline"}; filename="${artifact.filename}"`,
        "x-sure-report-sha256": artifact.sha256,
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
      });
    }
    return true;
  }

  return false;
}

export { buildPayrollTaxSummaryPayload, buildSelfEmployedTaxPayload };
