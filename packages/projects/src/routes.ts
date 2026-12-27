// SPDX-License-Identifier: MIT
// Conditional optional HTTP routes for /api/projects/*, the proposal quote
// document endpoint, project T&E/commission routes, reports and the
// POST /api/payroll/runs/:id/pull-projects integration hook. Module gating is
// verified by the host/generated registry; every route additionally enforces
// explicit RBAC actions, MFA step-up where required and session actor
// attribution inside one Projects transaction.

import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import {
  buildProposalQuotePayload,
  buildProjectsReportPayload,
  renderProjectsReport,
  resolveProjectsReportType,
} from "./documents.js";
import {
  ProjectsStore,
  runProjectsTransaction,
  type ProjectsAccountingStorePort,
  type ProjectsExecutionContext,
  type ProjectsInventoryPort,
  type ProjectsMutationOptions,
  type ProjectsSubledgerPort,
} from "./store.js";

interface RouteScope {
  readonly companyId: string;
  readonly bookId: string;
  readonly roles: readonly string[];
}

interface RouteState {
  readonly driver: StoreDriver;
  readonly store: ProjectsAccountingStorePort & {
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
    can?(
      identity: unknown,
      action: string,
      context?: { companyId?: string; resource?: string; creatorId?: string },
    ): Promise<boolean> | boolean;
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
  readonly mfaAuthenticated?: boolean;
  readonly mfaMethod?: string;
}

interface RouteInnerContext {
  readonly session?: RouteSession | null;
  readonly authActive?: boolean;
}

export interface ProjectsRouteContext {
  readonly method: string;
  readonly path: string;
  readonly url: URL;
  readonly scope: RouteScope;
  readonly companyModules: {
    readonly inventory?: boolean;
    readonly payroll?: boolean;
    readonly projects: boolean;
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

function responseOf(context: ProjectsRouteContext): JsonResponse {
  const res = context.response as JsonResponse | null;
  if (!res || typeof res.writeHead !== "function" || typeof res.end !== "function") {
    throw new AccountingError("E_CLI_FAILED", "projects route requires a response object");
  }
  return res;
}

function wireJsonValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(wireJsonValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.num === "bigint" && typeof record.denom === "bigint") {
      return { num: record.num.toString(), denom: record.denom.toString() };
    }
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      if (child !== undefined) out[key] = wireJsonValue(child);
    }
    return out;
  }
  return value;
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

function cleanBody(body: Record<string, unknown>): Record<string, unknown> {
  const {
    companyId: _companyId,
    bookId: _bookId,
    createdBy: _createdBy,
    approvedBy: _approvedBy,
    postedBy: _postedBy,
    actorId: _actorId,
    actorRole: _actorRole,
    ...rest
  } = body;
  return rest;
}

function bodyIdempotencyKey(context: ProjectsRouteContext, body: Record<string, unknown>): string | undefined {
  for (const key of ["idempotencyKey", "idempotency_key"]) {
    const value = body[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const header =
    headerValue(context.request, "x-idempotency-key") ??
    headerValue(context.request, "idempotency-key");
  return typeof header === "string" && header.trim() ? header.trim() : undefined;
}

const MFA_STEP_UP_ACTIONS = new Set(["project:approve", "project:bill", "commission:approve"]);

async function requireProjectsPermission(
  context: ProjectsRouteContext,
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
  if (MFA_STEP_UP_ACTIONS.has(action) && userId && state.auth.isMfaEnabled?.(userId) === true) {
    if (session.mfaVerified !== true) {
      throw new AccountingError("E_MFA_REQUIRED", "MFA step-up is required for this projects action");
    }
  }
}

async function requireAnyPermission(
  context: ProjectsRouteContext,
  actions: readonly string[],
): Promise<void> {
  if (!context.state.authActive) return;
  let lastError: unknown = null;
  for (const action of actions) {
    try {
      await requireProjectsPermission(context, action);
      return;
    } catch (error) {
      lastError = error;
      if (
        error instanceof AccountingError &&
        (error.code === "E_AUTH_DENIED" || error.code === "E_MFA_REQUIRED" || error.code === "E_AUTH_UNAUTHENTICATED")
      ) {
        if (error.code !== "E_AUTH_DENIED") throw error;
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new AccountingError("E_AUTH_DENIED", "permission denied");
}

async function runMutation<T>(
  context: ProjectsRouteContext,
  store: ProjectsStore,
  actions: string | readonly string[],
  body: Record<string, unknown>,
  fn: (ctx: ProjectsExecutionContext, options: ProjectsMutationOptions) => Promise<T>,
  permissionMode: "all" | "any" = "all",
): Promise<T> {
  const actionList = typeof actions === "string" ? [actions] : actions;
  if (permissionMode === "any") await requireAnyPermission(context, actionList);
  else for (const action of actionList) await requireProjectsPermission(context, action);
  const inner = context.context;
  const actorId =
    context.state.authActive && inner?.session?.identity?.id
      ? String(inner.session.identity.id)
      : null;
  const idempotencyKey = bodyIdempotencyKey(context, body);
  const options: ProjectsMutationOptions = {
    ...(body.expectedVersion !== undefined ? { expectedVersion: Number(body.expectedVersion) } : {}),
  };
  const result = await runProjectsTransaction(
    context.state.driver,
    {
      companyId: context.scope.companyId,
      bookId: context.scope.bookId,
      actorId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
    (ctx) => fn(ctx, options),
  );
  const pending = findPendingWorm(result);
  if (pending && typeof context.state.store?.flushStrictWorm === "function") {
    await context.state.store.flushStrictWorm(context.scope.companyId, context.scope.bookId);
  }
  return result;
}

function findPendingWorm(value: unknown, seen = new Set<unknown>()): boolean {
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const record = value as Record<string, unknown>;
  if (
    record.glTransaction &&
    typeof record.glTransaction === "object" &&
    (record.glTransaction as { status?: unknown }).status === "posting_pending_worm"
  ) {
    return true;
  }
  if (record.status === "posting_pending_worm") return true;
  return Object.values(record).some((child) => findPendingWorm(child, seen));
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new AccountingError("E_CLI_ARGS", "invalid path segment encoding");
  }
}

function sendReport(
  res: JsonResponse,
  artifact: ReturnType<typeof renderProjectsReport>,
  options: {
    readonly format: string;
    readonly download: boolean;
    readonly filename: string;
    readonly type: string;
  },
): void {
  if (options.format === "json" && !options.download) {
    sendJson(res, 200, artifact.jsonData);
    return;
  }
  const headers: Record<string, string> = {
    "content-disposition": `${options.download ? "attachment" : "inline"}; filename="${options.filename}"`,
    "x-sure-report-type": options.type,
    "x-sure-report-sha256": artifact.contentSha256,
    "x-sure-report-sheets": String(artifact.sheetCount),
    "x-sure-report-guards": String(artifact.guards.length),
    ...(options.format === "html"
      ? {
          "content-security-policy":
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
          "x-frame-options": "DENY",
          "referrer-policy": "no-referrer",
        }
      : {}),
  };
  sendContent(
    res,
    200,
    options.format === "html"
      ? "text/html; charset=utf-8"
      : options.format === "csv"
        ? "text/csv; charset=utf-8"
        : "application/json; charset=utf-8",
    artifact.content,
    headers,
  );
}

export async function handleOptionalApiRoute(context: Record<string, unknown>): Promise<boolean> {
  const route = context as unknown as ProjectsRouteContext;
  const path = String(route.path ?? "");
  const method = String(route.method ?? "GET").toUpperCase();
  const pullMatch = /^\/api\/payroll\/runs\/([^/]+)\/pull-projects$/.exec(path);
  const isProjectsPath = path === "/api/projects" || path.startsWith("/api/projects/");
  if (!isProjectsPath && !pullMatch) return false;
  const modules = route.companyModules;
  if (isProjectsPath) {
    if (modules?.projects !== true) {
      throw new AccountingError("E_MODULE_DISABLED", "projects module is not enabled for this company");
    }
  } else {
    if (modules?.payroll !== true || modules?.projects !== true) {
      throw new AccountingError("E_MODULE_DISABLED", "payroll and projects modules must both be enabled");
    }
  }
  const res = responseOf(route);
  const scope = route.scope;
  const driver = route.state.driver;
  const subledgerPort = route.subledgerPort as ProjectsSubledgerPort | null | undefined;
  const inventoryPort = route.inventoryPort as ProjectsInventoryPort | null | undefined;
  const store = new ProjectsStore({
    driver,
    accountingStore: route.state.store,
    companyModules: route.companyModules,
    ...(subledgerPort ? { subledgerPort } : {}),
    ...(inventoryPort ? { inventoryPort } : {}),
  });

  if (pullMatch) {
    if (method !== "POST") return false;
    const runId = decodeSegment(pullMatch[1]!);
    const body = await readJsonBody(route.request);
    const result = await runMutation(
      route,
      store,
      ["payroll:prepare", "payroll:approve", "payroll:post"],
      body,
      (ctx) =>
        store.pullApprovedForPayroll(ctx, runId, {
          ...(Array.isArray(body.commissionIds)
            ? { commissionIds: body.commissionIds.map((value) => String(value)) }
            : {}),
          ...(typeof body.employeeId === "string" && body.employeeId ? { employeeId: body.employeeId } : {}),
          ...(Array.isArray(body.employeeIds)
            ? { employeeIds: body.employeeIds.map((value) => String(value)) }
            : {}),
        }),
      "any",
    );
    sendJson(res, 200, result);
    return true;
  }

  const segments = path.split("/").filter(Boolean).map(decodeSegment);
  if (segments[0] !== "api" || segments[1] !== "projects") return false;
  const resource = segments[2] ?? "";
  const id = segments[3];
  const action = segments[4];
  const subId = segments[5];
  const readScope = { companyId: scope.companyId, bookId: scope.bookId };

  // -------------------------------------------------------------- proposals
  if (resource === "proposals") {
    if (!id) {
      if (method === "GET") {
        await requireProjectsPermission(route, "project:read");
        const proposals = await store.listProposals({
          ...readScope,
          ...(route.url.searchParams.get("status") ? { status: route.url.searchParams.get("status")! } : {}),
          ...(route.url.searchParams.get("customerId") ? { customerId: route.url.searchParams.get("customerId")! } : {}),
          ...(route.url.searchParams.get("jobId") ? { jobId: route.url.searchParams.get("jobId")! } : {}),
        });
        sendJson(res, 200, { proposals, count: proposals.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(route.request);
        const proposal = await runMutation(route, store, "project:manage", body, (ctx) =>
          store.createProposal(ctx, cleanBody(body) as never),
        );
        sendJson(res, 200, { proposal });
        return true;
      }
      return false;
    }
    if (!action) {
      if (method === "GET") {
        await requireProjectsPermission(route, "project:read");
        const proposal = await store.getProposal({ ...readScope, id });
        sendJson(res, 200, { proposal });
        return true;
      }
      if (method === "PATCH") {
        const body = await readJsonBody(route.request);
        const proposal = await runMutation(route, store, "project:manage", body, (ctx, options) =>
          store.updateProposal(ctx, { ...cleanBody(body), id } as never, options),
        );
        sendJson(res, 200, { proposal });
        return true;
      }
      if (method === "DELETE") {
        const body = await readJsonBody(route.request);
        const deleted = await runMutation(route, store, "project:manage", body, (ctx) =>
          store.deleteProposal(ctx, id),
        );
        sendJson(res, 200, deleted);
        return true;
      }
      return false;
    }
    if (action === "send" && method === "POST") {
      const body = await readJsonBody(route.request);
      const proposal = await runMutation(route, store, "project:manage", body, (ctx, options) =>
        store.sendProposal(ctx, id, options),
      );
      sendJson(res, 200, { proposal });
      return true;
    }
    if (action === "lose" && method === "POST") {
      const body = await readJsonBody(route.request);
      const proposal = await runMutation(route, store, "project:manage", body, (ctx, options) =>
        store.loseProposal(ctx, id, options),
      );
      sendJson(res, 200, { proposal });
      return true;
    }
    if (action === "win" && method === "POST") {
      const body = await readJsonBody(route.request);
      const result = await runMutation(route, store, "project:approve", body, (ctx, options) =>
        store.winProposal(ctx, id, {
          ...options,
          ...(body.createJob !== undefined ? { createJob: body.createJob === true || body.createJob === "true" } : {}),
          ...(typeof body.jobId === "string" && body.jobId ? { jobId: body.jobId } : {}),
          ...(typeof body.jobCode === "string" && body.jobCode ? { jobCode: body.jobCode } : {}),
          ...(typeof body.jobName === "string" && body.jobName ? { jobName: body.jobName } : {}),
          ...(body.reserveInventory !== undefined
            ? { reserveInventory: body.reserveInventory === true || body.reserveInventory === "true" }
            : {}),
        }),
      );
      sendJson(res, 200, result);
      return true;
    }
    if (action === "convert-invoice" && method === "POST") {
      const body = await readJsonBody(route.request);
      const result = await runMutation(route, store, "project:bill", body, (ctx, options) =>
        store.convertToInvoice(ctx, id, {
          ...options,
          ...(typeof body.invoiceNumber === "string" && body.invoiceNumber ? { invoiceNumber: body.invoiceNumber } : {}),
          ...(typeof body.issueDate === "string" && body.issueDate ? { issueDate: body.issueDate } : {}),
          ...(typeof body.dueDate === "string" && body.dueDate ? { dueDate: body.dueDate } : {}),
          ...(body.includeProposalLines !== undefined
            ? { includeProposalLines: body.includeProposalLines === true || body.includeProposalLines === "true" }
            : {}),
          ...(body.includeUnbilledTime !== undefined
            ? { includeUnbilledTime: body.includeUnbilledTime === true || body.includeUnbilledTime === "true" }
            : {}),
          ...(body.includeUnbilledExpenses !== undefined
            ? { includeUnbilledExpenses: body.includeUnbilledExpenses === true || body.includeUnbilledExpenses === "true" }
            : {}),
          ...(body.issueInventory !== undefined
            ? { issueInventory: body.issueInventory === true || body.issueInventory === "true" }
            : {}),
          ...(body.accrueCommissions !== undefined
            ? { accrueCommissions: body.accrueCommissions === true || body.accrueCommissions === "true" }
            : {}),
          ...(typeof body.currencyId === "string" && body.currencyId ? { currencyId: body.currencyId } : {}),
          ...(body.memo !== undefined ? { memo: body.memo as string | null } : {}),
          ...(typeof body.revenueAccountId === "string" && body.revenueAccountId
            ? { revenueAccountId: body.revenueAccountId }
            : {}),
          ...(body.taxAmount !== undefined ? { taxAmount: body.taxAmount } : {}),
        }),
      );
      sendJson(res, 200, result);
      return true;
    }
    if (
      ["void-invoice", "cancel-invoice", "compensate-invoice", "void"].includes(action) &&
      method === "POST"
    ) {
      const body = await readJsonBody(route.request);
      const result = await runMutation(route, store, "project:bill", body, (ctx, options) =>
        store.compensateConvertedInvoice(ctx, id, {
          ...options,
          ...(typeof body.postDate === "string" && body.postDate ? { postDate: body.postDate } : {}),
          ...(body.memo !== undefined ? { memo: body.memo as string | null } : {}),
        }),
      );
      sendJson(res, 200, result);
      return true;
    }
    if ((action === "document" || action === "quote") && method === "GET") {
      await requireProjectsPermission(route, "project:read");
      const format = (route.url.searchParams.get("format") ?? "html").toLowerCase();
      if (format !== "html" && format !== "json") {
        throw new AccountingError("E_CLI_ARGS", "format must be html or json for proposal-quote");
      }
      const downloadRaw = (route.url.searchParams.get("download") ?? "").toLowerCase();
      if (downloadRaw !== "" && !["0", "1", "true", "false"].includes(downloadRaw)) {
        throw new AccountingError("E_CLI_ARGS", "download must be true or false");
      }
      const download = downloadRaw === "1" || downloadRaw === "true";
      const payload = await buildProposalQuotePayload(driver, {
        companyId: scope.companyId,
        bookId: scope.bookId,
        proposalId: id,
        ...(route.url.searchParams.get("generatedAt")
          ? { generatedAt: route.url.searchParams.get("generatedAt")! }
          : {}),
        ...(route.url.searchParams.get("title") ? { title: route.url.searchParams.get("title")! } : {}),
      });
      const artifact = renderProjectsReport(payload, { format });
      sendReport(res, artifact, {
        format,
        download,
        filename: `proposal-quote-${id}.${format}`,
        type: "proposal-quote",
      });
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------ time entries
  if (resource === "time" || resource === "time-entries") {
    if (id === "bill" && method === "POST") {
      const body = await readJsonBody(route.request);
      const result = await runMutation(route, store, "project:bill", body, (ctx, options) =>
        store.billProjectTimeAndExpenses(ctx, cleanBody(body) as never, null, options),
      );
      sendJson(res, 200, result);
      return true;
    }
    if (!id) {
      if (method === "GET") {
        await requireProjectsPermission(route, "project:read");
        const entries = await store.listTimeEntries({
          ...readScope,
          ...(route.url.searchParams.get("jobId") ? { jobId: route.url.searchParams.get("jobId")! } : {}),
          ...(route.url.searchParams.get("employeeId") ? { employeeId: route.url.searchParams.get("employeeId")! } : {}),
          ...(route.url.searchParams.get("status") ? { status: route.url.searchParams.get("status")! } : {}),
          ...(route.url.searchParams.get("invoiceId") ? { invoiceId: route.url.searchParams.get("invoiceId")! } : {}),
        });
        sendJson(res, 200, { timeEntries: entries, count: entries.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(route.request);
        const actions =
          body.status === "approved" ? ["project:manage", "project:approve"] : "project:manage";
        const entry = await runMutation(route, store, actions, body, (ctx) =>
          store.createTimeEntry(ctx, cleanBody(body) as never),
        );
        sendJson(res, 200, { timeEntry: entry });
        return true;
      }
      return false;
    }
    if (!action) {
      if (method === "GET") {
        await requireProjectsPermission(route, "project:read");
        const entry = await store.getTimeEntry({ ...readScope, id });
        sendJson(res, 200, { timeEntry: entry });
        return true;
      }
      if (method === "PATCH") {
        const body = await readJsonBody(route.request);
        const actions =
          body.status === "approved" ? ["project:manage", "project:approve"] : "project:manage";
        const entry = await runMutation(route, store, actions, body, (ctx, options) =>
          store.updateTimeEntry(ctx, { ...cleanBody(body), id } as never, options),
        );
        sendJson(res, 200, { timeEntry: entry });
        return true;
      }
      if (method === "DELETE") {
        const body = await readJsonBody(route.request);
        const deleted = await runMutation(route, store, "project:manage", body, (ctx) =>
          store.deleteTimeEntry(ctx, id),
        );
        sendJson(res, 200, deleted);
        return true;
      }
      return false;
    }
    if (action === "approve" && method === "POST") {
      const body = await readJsonBody(route.request);
      const entry = await runMutation(route, store, "project:approve", body, (ctx, options) =>
        store.approveTimeEntry(ctx, id, options),
      );
      sendJson(res, 200, { timeEntry: entry });
      return true;
    }
    return false;
  }

  // --------------------------------------------------------------- expenses
  if (resource === "expenses") {
    if (id === "bill" && method === "POST") {
      const body = await readJsonBody(route.request);
      const result = await runMutation(route, store, "project:bill", body, (ctx, options) =>
        store.billProjectTimeAndExpenses(ctx, cleanBody(body) as never, null, options),
      );
      sendJson(res, 200, result);
      return true;
    }
    if (!id) {
      if (method === "GET") {
        await requireProjectsPermission(route, "project:read");
        const expenses = await store.listExpenses({
          ...readScope,
          ...(route.url.searchParams.get("jobId") ? { jobId: route.url.searchParams.get("jobId")! } : {}),
          ...(route.url.searchParams.get("employeeId") ? { employeeId: route.url.searchParams.get("employeeId")! } : {}),
          ...(route.url.searchParams.get("status") ? { status: route.url.searchParams.get("status")! } : {}),
          ...(route.url.searchParams.get("invoiceId") ? { invoiceId: route.url.searchParams.get("invoiceId")! } : {}),
        });
        sendJson(res, 200, { expenses, count: expenses.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(route.request);
        const actions =
          body.status === "approved" ? ["project:manage", "project:approve"] : "project:manage";
        const expense = await runMutation(route, store, actions, body, (ctx) =>
          store.createExpense(ctx, cleanBody(body) as never),
        );
        sendJson(res, 200, { expense });
        return true;
      }
      return false;
    }
    if (!action) {
      if (method === "GET") {
        await requireProjectsPermission(route, "project:read");
        const expense = await store.getExpense({ ...readScope, id });
        sendJson(res, 200, { expense });
        return true;
      }
      if (method === "PATCH") {
        const body = await readJsonBody(route.request);
        const actions =
          body.status === "approved" ? ["project:manage", "project:approve"] : "project:manage";
        const expense = await runMutation(route, store, actions, body, (ctx, options) =>
          store.updateExpense(ctx, { ...cleanBody(body), id } as never, options),
        );
        sendJson(res, 200, { expense });
        return true;
      }
      if (method === "DELETE") {
        const body = await readJsonBody(route.request);
        const deleted = await runMutation(route, store, "project:manage", body, (ctx) =>
          store.deleteExpense(ctx, id),
        );
        sendJson(res, 200, deleted);
        return true;
      }
      return false;
    }
    if (action === "approve" && method === "POST") {
      const body = await readJsonBody(route.request);
      const expense = await runMutation(route, store, "project:approve", body, (ctx, options) =>
        store.approveExpense(ctx, id, options),
      );
      sendJson(res, 200, { expense });
      return true;
    }
    return false;
  }

  // -------------------------------------------------------------- jobs bill
  if (resource === "jobs" && id && action === "bill" && method === "POST") {
    const body = await readJsonBody(route.request);
    const result = await runMutation(route, store, "project:bill", body, (ctx, options) =>
      store.billProjectTimeAndExpenses(ctx, { ...cleanBody(body), jobId: id } as never, null, options),
    );
    sendJson(res, 200, result);
    return true;
  }

  // ----------------------------------------------------------- commissions
  if (resource === "commissions") {
    if (id === "approve" || id === "approve-bulk") {
      if (method !== "POST") return false;
      const body = await readJsonBody(route.request);
      const ids = Array.isArray(body.ids) ? body.ids.map((value) => String(value)) : [];
      const commissions = await runMutation(route, store, "commission:approve", body, (ctx) =>
        store.approveCommissions(ctx, ids),
      );
      sendJson(res, 200, { commissions, count: commissions.length });
      return true;
    }
    if (!id) {
      if (method === "GET") {
        await requireProjectsPermission(route, "commission:read");
        const commissions = await store.listCommissions({
          ...readScope,
          ...(route.url.searchParams.get("employeeId") ? { employeeId: route.url.searchParams.get("employeeId")! } : {}),
          ...(route.url.searchParams.get("status") ? { status: route.url.searchParams.get("status")! } : {}),
          ...(route.url.searchParams.get("proposalId") ? { proposalId: route.url.searchParams.get("proposalId")! } : {}),
          ...(route.url.searchParams.get("invoiceId") ? { invoiceId: route.url.searchParams.get("invoiceId")! } : {}),
          ...(route.url.searchParams.get("jobId") ? { jobId: route.url.searchParams.get("jobId")! } : {}),
          ...(route.url.searchParams.get("payrollRunId") ? { payrollRunId: route.url.searchParams.get("payrollRunId")! } : {}),
        });
        sendJson(res, 200, { commissions, count: commissions.length });
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(route.request);
        const commission = await runMutation(
          route,
          store,
          ["project:manage", "commission:approve"],
          body,
          (ctx) => store.createCommission(ctx, cleanBody(body) as never),
          "any",
        );
        sendJson(res, 200, { commission });
        return true;
      }
      return false;
    }
    if (!action) {
      if (method === "GET") {
        await requireProjectsPermission(route, "commission:read");
        const commission = await store.getCommission({ ...readScope, id });
        sendJson(res, 200, { commission });
        return true;
      }
      return false;
    }
    if (action === "approve" && method === "POST") {
      const body = await readJsonBody(route.request);
      const commission = await runMutation(route, store, "commission:approve", body, (ctx, options) =>
        store.approveCommission(ctx, id, options),
      );
      sendJson(res, 200, { commission });
      return true;
    }
    if (action === "void" && method === "POST") {
      const body = await readJsonBody(route.request);
      const commission = await runMutation(route, store, "commission:approve", body, (ctx, options) =>
        store.voidCommission(ctx, id, options),
      );
      sendJson(res, 200, { commission });
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- reports
  if (resource === "reports" && id && !action) {
    if (method !== "GET") return false;
    const reportType = resolveProjectsReportType(id);
    if (!reportType) throw new AccountingError("E_CLI_ARGS", `unknown projects report type "${id}"`);
    await requireProjectsPermission(
      route,
      reportType === "commission-statement" ? "commission:read" : "project:read",
    );
    const format = (route.url.searchParams.get("format") ?? "html").toLowerCase();
    const allowed = reportType === "proposal-quote" ? ["html", "json"] : ["html", "json", "csv"];
    if (!allowed.includes(format)) {
      throw new AccountingError("E_CLI_ARGS", `format for ${reportType} must be one of: ${allowed.join(", ")}`);
    }
    const downloadRaw = (route.url.searchParams.get("download") ?? "").toLowerCase();
    if (downloadRaw !== "" && !["0", "1", "true", "false"].includes(downloadRaw)) {
      throw new AccountingError("E_CLI_ARGS", "download must be true or false");
    }
    const download = downloadRaw === "1" || downloadRaw === "true";
    const params = Object.fromEntries(route.url.searchParams.entries());
    const payload = await buildProjectsReportPayload(driver, reportType, readScope, params);
    const artifact = renderProjectsReport(payload, { format });
    sendReport(res, artifact, {
      format,
      download,
      filename: `${reportType}-${artifact.generatedAt.slice(0, 10)}.${format}`,
      type: reportType,
    });
    return true;
  }

  return false;
}
