// SPDX-License-Identifier: MIT
// Lazy company branding module: validated text fields, optimistic concurrency
// and canonical inline-SVG logo storage sanitized by sure-document's
// sanitizeInlineSvg / SVG_LIMITS. No external URLs, HTML or SVG src is ever
// accepted; the stored logo is deterministic, content-hashed and bounded.

import { createHash } from "node:crypto";
import type { StoreDriver, StoreValue } from "@shing.wong/sure-store";
import { DocumentError, SVG_LIMITS, sanitizeInlineSvg } from "@shing.wong/sure-document";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import { boolParam, newId, readBool } from "./schema.js";

export interface CompanyBranding {
  companyId: string;
  displayName: string;
  legalName: string;
  addressLines: string[];
  email: string | null;
  phone: string | null;
  website: string | null;
  taxId: string | null;
  invoiceFooter: string | null;
  invoiceTerms: string | null;
  paymentInstructions: string | null;
  invoicePrefix: string;
  invoiceNumberPattern: string;
  accentColor: string;
  logoSvg: string | null;
  logoSha256: string | null;
  logoAlt: string | null;
  logoMaxHeightPt: number;
  logoMonochrome: boolean;
  version: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface SetBrandingInput {
  companyId?: string;
  expectedVersion?: number;
  displayName?: string | null;
  legalName?: string | null;
  addressLines?: string[] | null;
  email?: string | null;
  phone?: string | null;
  website?: string | null;
  taxId?: string | null;
  invoiceFooter?: string | null;
  invoiceTerms?: string | null;
  paymentInstructions?: string | null;
  invoicePrefix?: string | null;
  invoiceNumberPattern?: string | null;
  accentColor?: string | null;
}

export interface SetBrandingLogoInput {
  companyId?: string;
  expectedVersion?: number;
  svg?: string;
  base64?: string;
  alt?: string | null;
  maxHeight?: number;
  monochrome?: boolean;
}

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const DEFAULT_ACCENT = "#1f5f8b";
const DEFAULT_PREFIX = "INV-";
const DEFAULT_PATTERN = "{prefix}{year}-{seq}";
const DEFAULT_MAX_HEIGHT = 48;

function controlFree(value: string, label: string, max: number, allowEmpty = true): string {
  if (typeof value !== "string") throw new AccountingError("E_BRANDING_INVALID", `${label} must be a string`);
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) throw new AccountingError("E_BRANDING_INVALID", `${label} is required`);
  if (trimmed.length > max) throw new AccountingError("E_BRANDING_INVALID", `${label} must be at most ${max} characters`);
  if (CONTROL_RE.test(trimmed)) throw new AccountingError("E_BRANDING_INVALID", `${label} contains control characters`);
  return trimmed;
}

function optionalText(value: string | null | undefined, label: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = controlFree(value, label, max);
  return trimmed.length === 0 ? null : trimmed;
}

async function requireBrandingTable(driver: StoreDriver): Promise<void> {
  try {
    await driver.query("SELECT 1 AS ok FROM company_branding LIMIT 0");
  } catch {
    throw new AccountingError(
      "E_CLI_ARGS",
      "company branding requires the subledgers schema module; run db migrate --modules subledgers",
    );
  }
}

async function loadCompanyLegalName(driver: StoreDriver, companyId: string): Promise<string> {
  try {
    const rows = await driver.query(
      `SELECT legal_name FROM companies WHERE id = ${placeholderFor(driver, 1)} LIMIT 1`,
      [companyId],
    );
    if (rows[0]?.legal_name) return String(rows[0].legal_name);
    const anyCompany = await driver.query(`SELECT id FROM companies WHERE id = ${placeholderFor(driver, 1)} LIMIT 1`, [companyId]);
    if (!anyCompany[0]) throw new AccountingError("E_COMPANY_NOT_FOUND", `company "${companyId}" does not exist`);
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    // companies table absent: simple profile only has implicit default company
    if (companyId !== "default") {
      throw new AccountingError("E_COMPANY_NOT_FOUND", `company "${companyId}" does not exist`);
    }
  }
  return companyId === "default" ? "Default Company" : companyId;
}

function parseAddressLines(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === "string");
}

function mapBranding(row: Record<string, unknown> | undefined, companyId: string, companyLegalName: string): CompanyBranding {
  const fallbackName = companyLegalName;
  return {
    companyId,
    displayName: row?.display_name ? String(row.display_name) : fallbackName,
    legalName: row?.legal_name ? String(row.legal_name) : fallbackName,
    addressLines: parseAddressLines(row?.address_lines),
    email: row?.email == null ? null : String(row.email),
    phone: row?.phone == null ? null : String(row.phone),
    website: row?.website == null ? null : String(row.website),
    taxId: row?.tax_id == null ? null : String(row.tax_id),
    invoiceFooter: row?.invoice_footer == null ? null : String(row.invoice_footer),
    invoiceTerms: row?.invoice_terms == null ? null : String(row.invoice_terms),
    paymentInstructions: row?.payment_instructions == null ? null : String(row.payment_instructions),
    invoicePrefix: row?.invoice_prefix ? String(row.invoice_prefix) : DEFAULT_PREFIX,
    invoiceNumberPattern: row?.invoice_number_pattern ? String(row.invoice_number_pattern) : DEFAULT_PATTERN,
    accentColor: row?.accent_color ? String(row.accent_color) : DEFAULT_ACCENT,
    logoSvg: row?.logo_svg == null ? null : String(row.logo_svg),
    logoSha256: row?.logo_sha256 == null ? null : String(row.logo_sha256),
    logoAlt: row?.logo_alt == null ? null : String(row.logo_alt),
    logoMaxHeightPt: row?.logo_max_height_pt == null ? DEFAULT_MAX_HEIGHT : Number(row.logo_max_height_pt),
    logoMonochrome: row ? readBool(row.logo_monochrome) : false,
    version: row ? Number(row.version ?? 1) : 0,
    createdAt: row?.created_at == null ? null : String(row.created_at),
    updatedAt: row?.updated_at == null ? null : String(row.updated_at),
  };
}

async function readBrandingRow(driver: StoreDriver, companyId: string): Promise<Record<string, unknown> | undefined> {
  const rows = await driver.query(
    `SELECT * FROM company_branding WHERE company_id = ${placeholderFor(driver, 1)} LIMIT 1`,
    [companyId],
  );
  return rows[0];
}

export async function getBranding(driver: StoreDriver, input: string | { companyId?: string } = {}): Promise<CompanyBranding> {
  await requireBrandingTable(driver);
  const companyId = typeof input === "string" ? input : input.companyId ?? "default";
  const legalName = await loadCompanyLegalName(driver, companyId);
  const row = await readBrandingRow(driver, companyId);
  return mapBranding(row, companyId, legalName);
}

export async function setBranding(
  driver: StoreDriver,
  input: SetBrandingInput,
  _store?: unknown,
): Promise<CompanyBranding> {
  await requireBrandingTable(driver);
  const companyId = input.companyId ?? "default";
  const companyLegalName = await loadCompanyLegalName(driver, companyId);
  const existing = await readBrandingRow(driver, companyId);
  const current = mapBranding(existing, companyId, companyLegalName);
  if (input.expectedVersion !== undefined) {
    if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) {
      throw new AccountingError("E_BRANDING_INVALID", "expectedVersion must be a non-negative integer");
    }
    if (input.expectedVersion !== current.version && !(input.expectedVersion === 0 && current.version === 0)) {
      throw new AccountingError("E_CONFLICT", "branding version mismatch; re-fetch and retry", {
        expectedVersion: input.expectedVersion,
        currentVersion: current.version,
      });
    }
  }
  const fields: Record<string, unknown> = {};
  if (input.displayName !== undefined) fields.display_name = optionalText(input.displayName, "displayName", 200);
  if (input.legalName !== undefined) fields.legal_name = optionalText(input.legalName, "legalName", 200);
  if (input.addressLines !== undefined) {
    const lines = input.addressLines ?? [];
    if (!Array.isArray(lines) || lines.length > 10) {
      throw new AccountingError("E_BRANDING_INVALID", "addressLines must be an array of at most 10 lines");
    }
    const cleaned = lines.map((line, index) => {
      if (typeof line !== "string") {
        throw new AccountingError("E_BRANDING_INVALID", `addressLines[${index}] must be a string`);
      }
      return controlFree(line, `addressLines[${index}]`, 200);
    });
    fields.address_lines = JSON.stringify(cleaned);
  }
  if (input.email !== undefined) {
    const value = optionalText(input.email, "email", 254);
    if (value !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      throw new AccountingError("E_BRANDING_INVALID", "email is not a valid address");
    }
    fields.email = value;
  }
  if (input.phone !== undefined) fields.phone = optionalText(input.phone, "phone", 64);
  if (input.website !== undefined) {
    const value = optionalText(input.website, "website", 500);
    if (value !== null) {
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw new AccountingError("E_BRANDING_INVALID", "website must be a valid http(s) URL");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new AccountingError("E_BRANDING_INVALID", "website must be an http(s) URL");
      }
      if (parsed.username || parsed.password) {
        throw new AccountingError("E_BRANDING_INVALID", "website URL must not contain credentials");
      }
      if (!parsed.hostname) {
        throw new AccountingError("E_BRANDING_INVALID", "website URL must include a hostname");
      }
    }
    fields.website = value;
  }
  if (input.taxId !== undefined) fields.tax_id = optionalText(input.taxId, "taxId", 64);
  if (input.invoiceFooter !== undefined) fields.invoice_footer = optionalText(input.invoiceFooter, "invoiceFooter", 4000);
  if (input.invoiceTerms !== undefined) fields.invoice_terms = optionalText(input.invoiceTerms, "invoiceTerms", 4000);
  if (input.paymentInstructions !== undefined) {
    fields.payment_instructions = optionalText(input.paymentInstructions, "paymentInstructions", 4000);
  }
  if (input.invoicePrefix !== undefined) {
    const value = input.invoicePrefix === null ? "" : controlFree(input.invoicePrefix, "invoicePrefix", 20);
    if (!/^[A-Za-z0-9._/-]*$/.test(value)) {
      throw new AccountingError("E_BRANDING_INVALID", "invoicePrefix may contain only letters, digits, . _ / -");
    }
    fields.invoice_prefix = value;
  }
  if (input.invoiceNumberPattern !== undefined) {
    const value = input.invoiceNumberPattern === null ? DEFAULT_PATTERN : controlFree(input.invoiceNumberPattern, "invoiceNumberPattern", 100, false);
    if (!/^[A-Za-z0-9{}().:_ -]+$/.test(value) || !value.includes("{seq}")) {
      throw new AccountingError("E_BRANDING_INVALID", "invoiceNumberPattern must be a safe pattern containing {seq}");
    }
    fields.invoice_number_pattern = value;
  }
  if (input.accentColor !== undefined) {
    const value = input.accentColor === null ? DEFAULT_ACCENT : controlFree(input.accentColor, "accentColor", 7, false).toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(value)) {
      throw new AccountingError("E_BRANDING_INVALID", "accentColor must be a 6-digit hex color like #1f5f8b");
    }
    fields.accent_color = value;
  }
  const now = new Date().toISOString();
  const p = (index: number) => placeholderFor(driver, index);
  if (!existing) {
    const values: StoreValue[] = [
      newId(),
      companyId,
      (fields.display_name as string | null | undefined) ?? null,
      (fields.legal_name as string | null | undefined) ?? null,
      (fields.address_lines as string | null | undefined) ?? null,
      (fields.email as string | null | undefined) ?? null,
      (fields.phone as string | null | undefined) ?? null,
      (fields.website as string | null | undefined) ?? null,
      (fields.tax_id as string | null | undefined) ?? null,
      (fields.invoice_footer as string | null | undefined) ?? null,
      (fields.invoice_terms as string | null | undefined) ?? null,
      (fields.payment_instructions as string | null | undefined) ?? null,
      (fields.invoice_prefix as string | undefined) ?? DEFAULT_PREFIX,
      (fields.invoice_number_pattern as string | undefined) ?? DEFAULT_PATTERN,
      (fields.accent_color as string | undefined) ?? DEFAULT_ACCENT,
      null,
      null,
      null,
      DEFAULT_MAX_HEIGHT,
      boolParam(driver, false),
      1,
      now,
      now,
    ];
    const marks = values.map((_, index) => p(index + 1)).join(", ");
    try {
      await driver.execute(
        `INSERT INTO company_branding (id, company_id, display_name, legal_name, address_lines, email, phone, website, tax_id, invoice_footer, invoice_terms, payment_instructions, invoice_prefix, invoice_number_pattern, accent_color, logo_svg, logo_sha256, logo_alt, logo_max_height_pt, logo_monochrome, version, created_at, updated_at) VALUES (${marks})`,
        values,
      );
    } catch (error) {
      if (/unique constraint|duplicate key|UNIQUE constraint/i.test(error instanceof Error ? error.message : String(error))) {
        throw new AccountingError("E_CONFLICT", "branding row changed concurrently; re-fetch and retry");
      }
      throw error;
    }
  } else {
    const columns = Object.keys(fields);
    const values: StoreValue[] = [];
    for (const column of columns) {
      const value = fields[column];
      values.push(typeof value === "boolean" ? boolParam(driver, value) : (value as StoreValue));
    }
    const assignments = columns.map((column, index) => `${column} = ${p(index + 1)}`);
    values.push(now);
    assignments.push(`updated_at = ${p(values.length)}`);
    const companyMark = p(values.length + 1);
    values.push(companyId);
    const versionMark = p(values.length + 1);
    values.push(Number(existing.version ?? 1));
    const result = await driver.execute(
      `UPDATE company_branding SET ${assignments.join(", ")}, version = version + 1 WHERE company_id = ${companyMark} AND version = ${versionMark}`,
      values,
    );
    if (result.affectedRows === 0) {
      throw new AccountingError("E_CONFLICT", "branding row changed concurrently; re-fetch and retry");
    }
  }
  return getBranding(driver, { companyId });
}

export const upsertBranding = setBranding;

export async function setBrandingLogo(
  driver: StoreDriver,
  input: SetBrandingLogoInput,
  _store?: unknown,
): Promise<CompanyBranding> {
  await requireBrandingTable(driver);
  const companyId = input.companyId ?? "default";
  const companyLegalName = await loadCompanyLegalName(driver, companyId);
  if (input.svg !== undefined && input.base64 !== undefined) {
    throw new AccountingError("E_BRANDING_INVALID", "supply either svg or base64, not both");
  }
  if (input.svg === undefined && input.base64 === undefined) {
    throw new AccountingError("E_BRANDING_INVALID", "logo svg or base64 is required");
  }
  let svgText: string;
  if (input.base64 !== undefined) {
    if (typeof input.base64 !== "string") throw new AccountingError("E_BRANDING_INVALID", "base64 must be a string");
    if (input.base64.length > Math.ceil((SVG_LIMITS.maxBytes * 4) / 3) + 16) {
      throw new AccountingError("E_SVG", `logo exceeds the ${SVG_LIMITS.maxBytes}-byte limit`);
    }
    if (!/^[A-Za-z0-9+/=\s]+$/.test(input.base64)) {
      throw new AccountingError("E_BRANDING_INVALID", "logo base64 contains invalid characters");
    }
    const bytes = Buffer.from(input.base64, "base64");
    if (bytes.byteLength === 0) {
      throw new AccountingError("E_BRANDING_INVALID", "logo base64 decoded to empty data");
    }
    if (bytes.byteLength > SVG_LIMITS.maxBytes) {
      throw new AccountingError("E_SVG", `logo exceeds the ${SVG_LIMITS.maxBytes}-byte limit`);
    }
    try {
      svgText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new AccountingError("E_BRANDING_INVALID", "logo base64 is not valid UTF-8 SVG text");
    }
  } else {
    if (typeof input.svg !== "string") throw new AccountingError("E_BRANDING_INVALID", "svg must be a string");
    svgText = input.svg;
  }
  if (Buffer.byteLength(svgText, "utf8") > SVG_LIMITS.maxBytes) {
    throw new AccountingError("E_SVG", `logo exceeds the ${SVG_LIMITS.maxBytes}-byte limit`);
  }
  const trimmed = svgText.trim();
  if (!trimmed.startsWith("<svg") || !trimmed.endsWith("</svg>")) {
    throw new AccountingError("E_BRANDING_INVALID", "logo must be plain inline SVG markup (no preamble or HTML)");
  }
  const existing = await readBrandingRow(driver, companyId);
  const current = mapBranding(existing, companyId, companyLegalName);
  if (input.expectedVersion !== undefined) {
    if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) {
      throw new AccountingError("E_BRANDING_INVALID", "expectedVersion must be a non-negative integer");
    }
    if (input.expectedVersion !== current.version) {
      throw new AccountingError("E_CONFLICT", "branding version mismatch; re-fetch and retry", {
        expectedVersion: input.expectedVersion,
        currentVersion: current.version,
      });
    }
  }
  const altRaw = input.alt === undefined ? current.displayName : input.alt;
  const alt = altRaw === null ? null : controlFree(String(altRaw), "alt", 200);
  const maxHeight = input.maxHeight ?? current.logoMaxHeightPt ?? DEFAULT_MAX_HEIGHT;
  if (!Number.isInteger(maxHeight) || maxHeight < 4 || maxHeight > 300) {
    throw new AccountingError("E_BRANDING_INVALID", "maxHeight must be an integer between 4 and 300 points");
  }
  const monochrome = input.monochrome ?? current.logoMonochrome;
  let sanitized: string;
  try {
    sanitized = sanitizeInlineSvg(trimmed, { ...(alt !== null ? { alt } : {}), monochrome: Boolean(monochrome) });
  } catch (error) {
    if (error instanceof DocumentError) {
      throw new AccountingError("E_SVG", error.message, { documentCode: error.code, ...(error.details ?? {}) });
    }
    throw error;
  }
  const sha256 = createHash("sha256").update(sanitized, "utf8").digest("hex");
  const now = new Date().toISOString();
  const p = (index: number) => placeholderFor(driver, index);
  if (!existing) {
    const values: StoreValue[] = [
      newId(), companyId, null, null, null, null, null, null, null, null, null, null,
      DEFAULT_PREFIX, DEFAULT_PATTERN, DEFAULT_ACCENT,
      sanitized, sha256, alt, maxHeight, boolParam(driver, Boolean(monochrome)), 1, now, now,
    ];
    const marks = values.map((_, index) => p(index + 1)).join(", ");
    try {
      await driver.execute(
        `INSERT INTO company_branding (id, company_id, display_name, legal_name, address_lines, email, phone, website, tax_id, invoice_footer, invoice_terms, payment_instructions, invoice_prefix, invoice_number_pattern, accent_color, logo_svg, logo_sha256, logo_alt, logo_max_height_pt, logo_monochrome, version, created_at, updated_at) VALUES (${marks})`,
        values,
      );
    } catch (error) {
      if (/unique constraint|duplicate key|UNIQUE constraint/i.test(error instanceof Error ? error.message : String(error))) {
        throw new AccountingError("E_CONFLICT", "branding row changed concurrently; re-fetch and retry");
      }
      throw error;
    }
  } else {
    const values: StoreValue[] = [sanitized, sha256, alt, maxHeight, boolParam(driver, Boolean(monochrome)), now, companyId, Number(existing.version ?? 1)];
    const result = await driver.execute(
      `UPDATE company_branding SET logo_svg = ${p(1)}, logo_sha256 = ${p(2)}, logo_alt = ${p(3)}, logo_max_height_pt = ${p(4)}, logo_monochrome = ${p(5)}, updated_at = ${p(6)}, version = version + 1 WHERE company_id = ${p(7)} AND version = ${p(8)}`,
      values,
    );
    if (result.affectedRows === 0) throw new AccountingError("E_CONFLICT", "branding row changed concurrently; re-fetch and retry");
  }
  return getBranding(driver, { companyId });
}

export async function clearBrandingLogo(
  driver: StoreDriver,
  input: { companyId?: string; expectedVersion?: number } = {},
  _store?: unknown,
): Promise<CompanyBranding> {
  await requireBrandingTable(driver);
  const companyId = input.companyId ?? "default";
  const companyLegalName = await loadCompanyLegalName(driver, companyId);
  if (input.expectedVersion !== undefined) {
    if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) {
      throw new AccountingError("E_BRANDING_INVALID", "expectedVersion must be a non-negative integer");
    }
  }
  const existing = await readBrandingRow(driver, companyId);
  const current = mapBranding(existing, companyId, companyLegalName);
  if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) {
    throw new AccountingError("E_CONFLICT", "branding version mismatch; re-fetch and retry", {
      expectedVersion: input.expectedVersion,
      currentVersion: current.version,
    });
  }
  if (!existing) return getBranding(driver, { companyId });
  const p = (index: number) => placeholderFor(driver, index);
  const now = new Date().toISOString();
  const result = await driver.execute(
    `UPDATE company_branding SET logo_svg = NULL, logo_sha256 = NULL, logo_alt = NULL, logo_monochrome = ${p(1)}, updated_at = ${p(2)}, version = version + 1 WHERE company_id = ${p(3)} AND version = ${p(4)}`,
    [boolParam(driver, false), now, companyId, Number(existing.version ?? 1)],
  );
  if (result.affectedRows === 0) throw new AccountingError("E_CONFLICT", "branding row changed concurrently; re-fetch and retry");
  return getBranding(driver, { companyId });
}
