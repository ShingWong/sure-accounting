// SPDX-License-Identifier: MIT
// Typed JSON client for the sure-accounting host API. CSRF is double-submit
// via the cookie set by the server and the x-csrf-token header from session.

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(message: string, status: number, code = "E_CLI_FAILED", details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let csrfToken = "";
let activeCompanyId = "";
let activeBookId = "";

export function setCsrfToken(token: string): void {
  if (typeof token === "string") csrfToken = token;
}

export function setActiveScope(companyId: string | null, bookId: string | null): void {
  activeCompanyId = companyId ?? "";
  activeBookId = bookId ?? "";
}

export interface ApiRequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  headers?: Record<string, string>;
}

export async function api<T = Record<string, unknown>>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const hasHeader = (name: string): boolean =>
    Object.keys(headers).some((key) => key.toLowerCase() === name);
  if (activeCompanyId && !hasHeader("x-company-id")) headers["x-company-id"] = activeCompanyId;
  if (activeBookId && !hasHeader("x-book-id")) headers["x-book-id"] = activeBookId;
  if (method !== "GET") {
    headers["x-csrf-token"] = csrfToken;
    if (options.body !== undefined && !hasHeader("content-type")) headers["content-type"] = "application/json";
  }
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch (error) {
    throw new ApiError(error instanceof Error ? error.message : "network request failed", 0, "E_CLI_FAILED");
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  if (!response.ok || payload.ok === false) {
    throw new ApiError(
      typeof payload.error === "string" ? payload.error : `request failed (${response.status})`,
      response.status,
      typeof payload.code === "string" ? payload.code : "E_CLI_FAILED",
      payload.details,
    );
  }
  const data = (payload.data ?? payload) as Record<string, unknown>;
  if (typeof data.csrfToken === "string") csrfToken = data.csrfToken;
  return data as T;
}

export async function rawUpload(path: string, body: Blob | ArrayBuffer, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const requestHeaders: Record<string, string> = { ...headers, "x-csrf-token": csrfToken };
  if (activeCompanyId) requestHeaders["x-company-id"] = activeCompanyId;
  if (activeBookId) requestHeaders["x-book-id"] = activeBookId;
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: requestHeaders,
    body,
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || payload.ok === false) {
    throw new ApiError(
      typeof payload.error === "string" ? payload.error : `request failed (${response.status})`,
      response.status,
      typeof payload.code === "string" ? payload.code : "E_CLI_FAILED",
      payload.details,
    );
  }
  return (payload.data ?? payload) as Record<string, unknown>;
}

export async function rawDownload(path: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (activeCompanyId) headers["x-company-id"] = activeCompanyId;
  if (activeBookId) headers["x-book-id"] = activeBookId;
  const response = await fetch(path, { credentials: "same-origin", headers });
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    throw new ApiError(
      typeof payload.error === "string" ? payload.error : `download failed (${response.status})`,
      response.status,
      typeof payload.code === "string" ? payload.code : "E_CLI_FAILED",
      payload.details,
    );
  }
  return response;
}

export function currentCsrfToken(): string {
  return csrfToken;
}
