// SPDX-License-Identifier: MIT
// Generic AR invoice payment-link provider hook. The host and reports layers
// never depend on a payment vertical or provider SDK; verticals can inject a
// provider that returns a validated HTTPS or /public/ checkout URL.

import { AccountingError } from "./errors.js";

export interface InvoicePaymentLinkInput {
  readonly companyId: string;
  readonly bookId: string;
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly customerId: string;
  readonly amountDue: { readonly num: bigint; readonly denom: bigint };
  readonly currency: string;
}

export interface InvoicePaymentLinkResult {
  readonly url: string;
  readonly label?: string;
  readonly qrPayload?: string;
  readonly expiresAt?: string;
}

export interface InvoicePaymentLinkProvider {
  resolveInvoicePaymentLink(input: InvoicePaymentLinkInput): Promise<InvoicePaymentLinkResult | null> | InvoicePaymentLinkResult | null;
}

export interface ValidatePaymentLinkOptions {
  readonly allowLocalhostHttp?: boolean;
}

function containsControl(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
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
  const label = record.label === undefined ? undefined : String(record.label);
  if (label !== undefined && (label.length > 120 || containsControl(label))) {
    throw new AccountingError("E_REPORT_GUARD", "invoice payment link label is invalid");
  }
  const qrPayload = record.qrPayload === undefined ? undefined : String(record.qrPayload);
  if (qrPayload !== undefined && (qrPayload.length > 2048 || containsControl(qrPayload))) {
    throw new AccountingError("E_REPORT_GUARD", "invoice payment QR payload is invalid");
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
