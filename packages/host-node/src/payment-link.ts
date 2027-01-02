// SPDX-License-Identifier: MIT
// Generic AR invoice payment-link provider hook. The host and reports layers
// never depend on a payment vertical or provider SDK; verticals can inject a
// provider that returns a validated HTTPS or /public/ checkout URL.

import { AccountingError } from "./errors.js";

const MAX_QR_SVG_BYTES = 64 * 1024;

export interface InvoicePaymentLinkInput {
  readonly companyId: string;
  readonly bookId: string;
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly customerId: string;
  readonly amountDue: { readonly num: bigint; readonly denom: bigint };
  readonly currency: string;
  readonly driver?: unknown;
}

export interface InvoicePaymentLinkResult {
  readonly url: string;
  readonly label?: string;
  readonly qrPayload?: string;
  readonly qrText?: string;
  readonly qrSvg?: string;
  readonly expiresAt?: string;
}

export interface InvoicePaymentLinkProvider {
  readonly verticalId?: string;
  readonly priority?: number;
  resolveInvoicePaymentLink(input: InvoicePaymentLinkInput): Promise<InvoicePaymentLinkResult | null> | InvoicePaymentLinkResult | null;
}

export interface ValidatePaymentLinkOptions {
  readonly allowLocalhostHttp?: boolean;
}

function containsControl(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function optionalBoundedText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max || containsControl(value)) {
    throw new AccountingError("E_REPORT_GUARD", `invoice payment ${label} is invalid`);
  }
  return value;
}

export function validateInvoicePaymentLinkResult(
  value: unknown,
  options: ValidatePaymentLinkOptions = {},
): InvoicePaymentLinkResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AccountingError("E_REPORT_GUARD", "invoice payment link provider must return an object or null");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.url !== "string" || record.url.length === 0 || record.url.length > 2048) {
    throw new AccountingError("E_REPORT_GUARD", "invoice payment link URL is required and bounded");
  }
  const url = record.url.trim();
  if (url !== record.url) throw new AccountingError("E_REPORT_GUARD", "invoice payment link URL must not have surrounding whitespace");
  if (containsControl(url) || url.includes("\\") || /^\/\//.test(url)) {
    throw new AccountingError("E_REPORT_GUARD", "invoice payment link URL contains forbidden characters");
  }
  let valid = false;
  if (url.startsWith("/public/")) {
    const pathPart = url.split(/[?#]/)[0] ?? "";
    const segments = pathPart.split("/");
    if (segments.some((segment) => segment === ".." || segment === ".")) {
      throw new AccountingError("E_REPORT_GUARD", "invoice payment link path traversal is forbidden");
    }
    valid = pathPart.length > "/public/".length;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new AccountingError("E_REPORT_GUARD", "invoice payment link URL is invalid");
    }
    if (parsed.protocol === "https:") {
      valid = Boolean(parsed.hostname);
    } else if (
      options.allowLocalhostHttp === true &&
      parsed.protocol === "http:" &&
      ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)
    ) {
      valid = true;
    }
    if (valid && (parsed.username || parsed.password)) {
      throw new AccountingError("E_REPORT_GUARD", "invoice payment link URL must not contain credentials");
    }
    if (valid && parsed.pathname.split("/").some((segment) => segment === "..")) {
      throw new AccountingError("E_REPORT_GUARD", "invoice payment link path traversal is forbidden");
    }
  }
  if (!valid) {
    throw new AccountingError("E_REPORT_GUARD", "invoice payment link URL must be https:// or /public/...");
  }
  const label = optionalBoundedText(record.label, "link label", 120);
  const qrPayload = optionalBoundedText(record.qrPayload, "QR payload", 2048);
  const qrText = optionalBoundedText(record.qrText, "QR text", 2048);
  let qrSvg: string | undefined;
  if (record.qrSvg !== undefined) {
    if (typeof record.qrSvg !== "string") {
      throw new AccountingError("E_REPORT_GUARD", "invoice payment QR SVG must be a string");
    }
    const raw = record.qrSvg.trim();
    if (!raw.startsWith("<svg") || !raw.endsWith("</svg>")) {
      throw new AccountingError("E_REPORT_GUARD", "invoice payment QR SVG must be inline <svg> markup");
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_QR_SVG_BYTES) {
      throw new AccountingError("E_REPORT_GUARD", `invoice payment QR SVG exceeds the ${MAX_QR_SVG_BYTES}-byte limit`);
    }
    if (
      /<!doctype|<!entity|<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\bon[a-z]+\s*=|javascript:|data:|@import|url\s*\(/i.test(raw) ||
      /(?:href|xlink:href|src)\s*=\s*["'](?!\s*#)/i.test(raw)
    ) {
      throw new AccountingError("E_REPORT_GUARD", "invoice payment QR SVG contains forbidden active content or external references");
    }
    qrSvg = raw;
  }
  let expiresAt: string | undefined;
  if (record.expiresAt !== undefined) {
    if (typeof record.expiresAt !== "string" || containsControl(record.expiresAt) || Number.isNaN(Date.parse(record.expiresAt))) {
      throw new AccountingError("E_REPORT_GUARD", "invoice payment link expiresAt is invalid");
    }
    expiresAt = record.expiresAt;
  }
  return Object.freeze({
    url,
    ...(label !== undefined && label.length > 0 ? { label } : {}),
    ...(qrPayload !== undefined && qrPayload.length > 0 ? { qrPayload } : {}),
    ...(qrText !== undefined && qrText.length > 0 ? { qrText } : {}),
    ...(qrSvg !== undefined && qrSvg.length > 0 ? { qrSvg } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  });
}

export async function resolveInvoicePaymentLink(
  provider: InvoicePaymentLinkProvider | null | undefined,
  input: InvoicePaymentLinkInput,
  options: ValidatePaymentLinkOptions = {},
): Promise<InvoicePaymentLinkResult | null> {
  if (!provider) return null;
  const result = await provider.resolveInvoicePaymentLink(input);
  if (result === null || result === undefined) return null;
  return validateInvoicePaymentLinkResult(result, options);
}

export async function resolveInvoicePaymentLinkFromProviders(
  providers: readonly InvoicePaymentLinkProvider[] | null | undefined,
  input: InvoicePaymentLinkInput,
  options: ValidatePaymentLinkOptions = {},
): Promise<InvoicePaymentLinkResult | null> {
  if (!providers || providers.length === 0) return null;
  const sorted = [...providers].sort((left, right) => {
    const leftPriority = typeof left.priority === "number" && Number.isFinite(left.priority) ? left.priority : 100;
    const rightPriority = typeof right.priority === "number" && Number.isFinite(right.priority) ? right.priority : 100;
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;
    const leftId = left.verticalId ?? "";
    const rightId = right.verticalId ?? "";
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
  for (const provider of sorted) {
    const result = await provider.resolveInvoicePaymentLink(input);
    if (result === null || result === undefined) continue;
    return validateInvoicePaymentLinkResult(result, options);
  }
  return null;
}
