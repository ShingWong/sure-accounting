// SPDX-License-Identifier: MIT
// Optional AI & mail workflows for sure-accounting. Every dependency on
// @shing.wong/sure-mail-model, @shing.wong/sure-gentic or a Positronic-style
// BrainPort is injectable and lazily loaded; deterministic offline behavior
// requires no network and never posts to the GL without explicit human MFA +
// RBAC/SoD approval.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { StoreDriver } from "@shing.wong/sure-store";
import {
  addRational as rationalAdd,
  compareRational,
  subRational as rationalSub,
} from "@shing.wong/sure-accounting-model";
import type { MailPort as SureMailModelPort, OutboundMessage } from "@shing.wong/sure-mail-model";
import { AccountingError } from "./errors.js";
import { validateInvoicePaymentLinkResult, type InvoicePaymentLinkProvider, type InvoicePaymentLinkResult } from "./payment-link.js";
import { boolParam, newId } from "./schema.js";
import type { AccountingStore } from "./store.js";
import type {
  AiProposal,
  AiProposalRequest,
  AiProviderPort,
  BrainPort,
  InboundMail,
  MailPort,
  OutboundMail,
} from "./ports.js";
import { loadSureGenticModule, loadSureMailModelModule } from "./ports.js";
import {
  appendWormEventSafe,
  approveInvoice,
  assertBookScope,
  createCustomer,
  createInvoice,
  createVendor,
  flushIfStrict,
  getInvoice,
  insertRow,
  listVendors,
  optionalText,
  parseRationalInput,
  ph,
  postInvoice,
  requiredText,
  tableExists,
  wireRational,
} from "./subledgers.js";

export interface AiProposalRecord {
  id: string;
  companyId: string;
  bookId: string | null;
  skillName: string;
  sourceAttachmentId: string | null;
  sourceMailId: string | null;
  confidence: { num: bigint; denom: bigint };
  proposedPayload: Record<string, unknown>;
  status: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  resultingTxId: string | null;
  resultingInvoiceId: string | null;
  createdBy: string | null;
  createdAt: string;
}

const MAX_MAIL_ATTACHMENTS = 32;
const MAX_MAIL_ATTACHMENT_BYTES = 16 * 1024 * 1024;
const CONTROL_CHARS_RE = /[\r\n\u0000-\u001f\u007f]/;

function assertSafeMailHeader(value: string, label: string, max = 500): string {
  if (typeof value !== "string") throw new AccountingError("E_CLI_ARGS", `${label} must be a string`);
  if (value.length > max) throw new AccountingError("E_CLI_ARGS", `${label} exceeds ${max} characters`);
  if (CONTROL_CHARS_RE.test(value)) {
    throw new AccountingError("E_CLI_ARGS", `${label} contains control characters (header injection rejected)`);
  }
  return value.trim();
}

function optionalSafeHeader(value: string | undefined | null, label: string, max = 500): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return assertSafeMailHeader(value, label, max);
}

function assertRegularFileWithin(path: string, maxBytes: number, label: string): number {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new AccountingError("E_CLI_ARGS", `${label} must be a regular non-symlink file`);
  }
  if (info.size > maxBytes) {
    throw new AccountingError("E_CLI_ARGS", `${label} exceeds ${maxBytes} bytes`);
  }
  return info.size;
}

function decodeAttachmentBase64(raw: string, label: string): Buffer {
  if (typeof raw !== "string" || raw.length > Math.ceil((MAX_MAIL_ATTACHMENT_BYTES * 4) / 3) + 8) {
    throw new AccountingError("E_CLI_ARGS", `${label} exceeds the 16 MiB attachment bound`);
  }
  const bytes = Buffer.from(raw, "base64");
  if (bytes.byteLength > MAX_MAIL_ATTACHMENT_BYTES) {
    throw new AccountingError("E_CLI_ARGS", `${label} exceeds the 16 MiB attachment bound`);
  }
  return bytes;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(Buffer.from(bytes)).digest("hex");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // fall through
    }
  }
  return {};
}

function mapAiProposal(row: Record<string, unknown>): AiProposalRecord {
  const confidenceNum = typeof row.confidence_num === "bigint" ? row.confidence_num : BigInt(String(row.confidence_num ?? 0));
  const confidenceDenom = typeof row.confidence_denom === "bigint" ? row.confidence_denom : BigInt(String(row.confidence_denom ?? 1));
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    bookId: row.book_id == null ? null : String(row.book_id),
    skillName: String(row.skill_name),
    sourceAttachmentId: row.source_attachment_id == null ? null : String(row.source_attachment_id),
    sourceMailId: row.source_mail_id == null ? null : String(row.source_mail_id),
    confidence: { num: confidenceNum, denom: confidenceDenom },
    proposedPayload: parseJsonObject(row.proposed_payload_json),
    status: String(row.status),
    reviewedBy: row.reviewed_by == null ? null : String(row.reviewed_by),
    reviewedAt: row.reviewed_at == null ? null : String(row.reviewed_at),
    resultingTxId: row.resulting_tx_id == null ? null : String(row.resulting_tx_id),
    resultingInvoiceId: row.resulting_invoice_id == null ? null : String(row.resulting_invoice_id),
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdAt: String(row.created_at),
  };
}

async function requireAiTables(driver: StoreDriver): Promise<void> {
  if (!(await tableExists(driver, "ai_proposals"))) {
    throw new AccountingError("E_AI_DISABLED", "AI workflows require the ai schema module; run db migrate --modules ai");
  }
}

async function getProposal(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; id: string },
): Promise<AiProposalRecord> {
  const companyId = input.companyId ?? "default";
  if (!input.bookId) throw new AccountingError("E_CLI_ARGS", "AI proposal queries require a bookId scope");
  const rows = await driver.query(
    `SELECT * FROM ai_proposals WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [input.id, companyId, input.bookId],
  );
  if (!rows[0]) throw new AccountingError("E_SUBLEDGER_NOT_FOUND", `AI proposal "${input.id}" not found`);
  return mapAiProposal(rows[0]);
}

export async function listAiProposals(
  driver: StoreDriver,
  input: { companyId?: string; bookId?: string; status?: string; skill?: string; limit?: number },
): Promise<AiProposalRecord[]> {
  await requireAiTables(driver);
  const companyId = input.companyId ?? "default";
  if (!input.bookId) throw new AccountingError("E_CLI_ARGS", "listAiProposals requires a bookId scope");
  const params: Array<string | number> = [companyId, input.bookId];
  let sql = `SELECT * FROM ai_proposals WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)}`;
  if (input.status) {
    params.push(input.status);
    sql += ` AND status = ${ph(driver, params.length)}`;
  }
  if (input.skill) {
    params.push(input.skill);
    sql += ` AND skill_name = ${ph(driver, params.length)}`;
  }
  sql += " ORDER BY created_at DESC, id DESC";
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new AccountingError("E_CLI_ARGS", "limit must be 1..1000");
  params.push(limit);
  sql += ` LIMIT ${ph(driver, params.length)}`;
  const rows = await driver.query(sql, params as never[]);
  return rows.map(mapAiProposal);
}

async function insertProposal(
  driver: StoreDriver,
  input: {
    id?: string;
    companyId: string;
    bookId: string;
    skillName: string;
    sourceAttachmentId?: string | null;
    sourceMailId?: string | null;
    confidenceNum: bigint;
    confidenceDenom: bigint;
    proposedPayload: Record<string, unknown>;
    createdBy?: string | null;
  },
): Promise<AiProposalRecord> {
  const id = input.id ?? newId();
  const now = new Date().toISOString();
  await insertRow(driver, "ai_proposals", {
    id,
    company_id: input.companyId,
    book_id: input.bookId,
    skill_name: input.skillName,
    source_attachment_id: input.sourceAttachmentId ?? null,
    source_mail_id: input.sourceMailId ?? null,
    confidence_num: input.confidenceNum,
    confidence_denom: input.confidenceDenom,
    proposed_payload_json: JSON.stringify(input.proposedPayload),
    status: "pending",
    reviewed_by: null,
    reviewed_at: null,
    resulting_tx_id: null,
    resulting_invoice_id: null,
    created_by: input.createdBy ?? null,
    created_at: now,
  });
  return getProposal(driver, { companyId: input.companyId, bookId: input.bookId, id });
}

function deterministicExtract(text: string): {
  docType: "bill" | "invoice";
  contactName: string | null;
  date: string | null;
  dueDate: string | null;
  currency: string | null;
  total: string | null;
  tax: string | null;
  accountRef: string | null;
  description: string | null;
  confidenceNumerator: bigint;
  confidenceDenominator: bigint;
} {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const docType = parsed.docType === "invoice" ? "invoice" : "bill";
      const totalRaw = parsed.total ?? parsed.amount;
      let total: string | null = null;
      if (totalRaw !== undefined && totalRaw !== null) {
        try {
          total = wireRational(parseRationalInput(totalRaw, "total")).num === "" ? null : (typeof totalRaw === "string" ? totalRaw : JSON.stringify(totalRaw));
          if (typeof totalRaw === "number" || typeof totalRaw === "bigint") total = String(totalRaw);
          // Keep a clean decimal/rational string for round-tripping.
          const parsedAmount = parseRationalInput(totalRaw, "total");
          total = parsedAmount.denom === 1n ? parsedAmount.num.toString() : `${parsedAmount.num.toString()}/${parsedAmount.denom.toString()}`;
        } catch {
          total = null;
        }
      }
      const contact = typeof parsed.vendor === "string" ? parsed.vendor : typeof parsed.contactName === "string" ? parsed.contactName : typeof parsed.customer === "string" ? parsed.customer : null;
      let tax: string | null = null;
      if (parsed.tax !== undefined && parsed.tax !== null) {
        try {
          const t = parseRationalInput(parsed.tax, "tax");
          tax = t.denom === 1n ? t.num.toString() : `${t.num.toString()}/${t.denom.toString()}`;
        } catch {
          tax = null;
        }
      }
      const fields = [contact, parsed.date, total].filter((value) => typeof value === "string" && value.length > 0).length;
      return {
        docType,
        contactName: contact ? chClean(contact, 200) : null,
        date: typeof parsed.date === "string" ? parsed.date.slice(0, 10) : null,
        dueDate: typeof parsed.dueDate === "string" ? parsed.dueDate.slice(0, 10) : null,
        currency: typeof parsed.currency === "string" ? parsed.currency.toUpperCase() : null,
        total,
        tax,
        accountRef: typeof parsed.account === "string" ? parsed.account : typeof parsed.accountCode === "string" ? parsed.accountCode : null,
        description: typeof parsed.description === "string" ? chClean(parsed.description, 500) : typeof parsed.memo === "string" ? chClean(parsed.memo, 500) : null,
        confidenceNumerator: BigInt(fields >= 3 ? 95 : fields >= 2 ? 70 : 40),
        confidenceDenominator: 100n,
      };
    } catch {
      // fall back to text parsing
    }
  }
  const lines = trimmed.split(/\r?\n/).slice(0, 200);
  const find = (pattern: RegExp): string | null => {
    for (const line of lines) {
      const match = pattern.exec(line);
      if (match && match[1]?.trim()) return match[1].trim();
    }
    return null;
  };
  const vendorRaw = find(/^(?:vendor|supplier|from|payee)\s*:\s*(.+)$/i);
  const customerRaw = find(/^(?:customer|client|bill\s*to)\s*:\s*(.+)$/i);
  const docType: "bill" | "invoice" = customerRaw && !vendorRaw ? "invoice" : "bill";
  const contactName = chClean(vendorRaw ?? customerRaw ?? "", 200) || null;
  const dateRaw = find(/^(?:date|invoice\s*date|bill\s*date)\s*:\s*(\d{4}-\d{2}-\d{2})/i);
  const dueRaw = find(/^(?:due\s*date|due)\s*:\s*(\d{4}-\d{2}-\d{2})/i);
  const totalRaw = find(/^(?:total|amount|grand\s*total|balance\s*due)\s*:\s*([^\s]+)/i);
  const taxRaw = find(/^(?:tax|tax\s*amount|vat)\s*:\s*([^\s]+)/i);
  const accountRaw = find(/^(?:account|account\s*code|expense\s*account)\s*:\s*(.+)$/i);
  const descriptionRaw = find(/^(?:description|memo)\s*:\s*(.+)$/i);
  let total: string | null = null;
  if (totalRaw) {
    try {
      const parsed = parseRationalInput(totalRaw.replaceAll(",", ""), "total");
      total = parsed.denom === 1n ? parsed.num.toString() : `${parsed.num.toString()}/${parsed.denom.toString()}`;
    } catch {
      total = null;
    }
  }
  let tax: string | null = null;
  if (taxRaw) {
    try {
      const parsed = parseRationalInput(taxRaw.replaceAll(",", ""), "tax");
      tax = parsed.denom === 1n ? parsed.num.toString() : `${parsed.num.toString()}/${parsed.denom.toString()}`;
    } catch {
      tax = null;
    }
  }
  const hasDate = Boolean(dateRaw && /^\d{4}-\d{2}-\d{2}$/.test(dateRaw));
  const fields = [contactName, hasDate ? dateRaw : null, total].filter(Boolean).length;
  return {
    docType,
    contactName,
    date: hasDate ? dateRaw : null,
    dueDate: dueRaw && /^\d{4}-\d{2}-\d{2}$/.test(dueRaw) ? dueRaw : null,
    currency: null,
    total,
    tax,
    accountRef: accountRaw ? compactAccountRef(accountRaw) : null,
    description: descriptionRaw ? chClean(descriptionRaw, 500) : null,
    confidenceNumerator: BigInt(fields >= 3 ? 95 : fields >= 2 ? 70 : fields === 1 ? 50 : 25),
    confidenceDenominator: 100n,
  };
}

function chClean(value: string, max: number): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function compactAccountRef(value: string): string {
  const trimmed = value.trim();
  const code = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed.split(/\s+/)[0] ?? "") ? (trimmed.split(/\s+/)[0] as string) : null;
  return code ?? trimmed.slice(0, 64);
}

async function resolveDefaultAccount(
  driver: StoreDriver,
  scope: { companyId: string; bookId: string },
  accountType: "EXPENSE" | "INCOME",
): Promise<Record<string, unknown>> {
  const rows = await driver.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND placeholder = ${ph(driver, 4)} AND account_type = ${ph(driver, 5)} ORDER BY COALESCE(code, ''), name, id`,
    [scope.companyId, scope.bookId, boolParam(driver, false), boolParam(driver, false), accountType],
  );
  if (!rows[0]) {
    throw new AccountingError("E_CLI_ARGS", `no ${accountType} account exists in the active book to classify the document`);
  }
  return rows[0];
}

async function resolveAccountReference(
  driver: StoreDriver,
  scope: { companyId: string; bookId: string },
  reference: string | null,
  fallbackType: "EXPENSE" | "INCOME",
): Promise<Record<string, unknown>> {
  if (reference) {
    const rows = await driver.query(
      `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND placeholder = ${ph(driver, 4)} AND account_type = ${ph(driver, 5)} AND (id = ${ph(driver, 6)} OR code = ${ph(driver, 7)} OR lower(name) = lower(${ph(driver, 8)}))`,
      [scope.companyId, scope.bookId, boolParam(driver, false), boolParam(driver, false), fallbackType, reference, reference, reference],
    );
    if (rows[0]) return rows[0];
    const escaped = reference.replace(/[\\%_]/g, "\\$&");
    const likeRows = await driver.query(
      `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND placeholder = ${ph(driver, 4)} AND account_type = ${ph(driver, 5)} AND lower(name) LIKE lower(${ph(driver, 6)}) ESCAPE '\\' ORDER BY COALESCE(code, ''), id LIMIT 1`,
      [scope.companyId, scope.bookId, boolParam(driver, false), boolParam(driver, false), fallbackType, `%${escaped}%`],
    );
    if (likeRows[0]) return likeRows[0];
  }
  return resolveDefaultAccount(driver, scope, fallbackType);
}

export interface DocumentIngestionInput {
  id?: string;
  companyId?: string;
  bookId: string;
  filename: string;
  mimeType?: string;
  bytes: Uint8Array | string;
  extractedText?: string;
  sourceMailId?: string | null;
  createdBy?: string | null;
  brainPort?: BrainPort;
  provider?: AiProviderPort;
  currencyId?: string | null;
}

/** Turn a receipt/invoice document into a pending draft proposal (never posts). */
export async function ingestDocument(
  driver: StoreDriver,
  store: AccountingStore,
  input: DocumentIngestionInput,
): Promise<{ proposal: AiProposalRecord; attachment: Record<string, unknown> | null; sourceSha256: string }> {
  const companyId = input.companyId ?? "default";
  const scope = { companyId, bookId: input.bookId };
  await requireAiTables(driver);
  await assertBookScope(driver, scope);
  const filenameRaw = requiredText(input.filename, "filename", 200);
  if (CONTROL_CHARS_RE.test(filenameRaw)) throw new AccountingError("E_CLI_ARGS", "filename contains control characters");
  const filename = filenameRaw.replace(/[\\/]/g, "_");
  if (input.mimeType !== undefined && (typeof input.mimeType !== "string" || input.mimeType.length > 200 || CONTROL_CHARS_RE.test(input.mimeType))) {
    throw new AccountingError("E_CLI_ARGS", "mimeType contains invalid characters");
  }
  const bytes = typeof input.bytes === "string" ? Buffer.from(input.bytes, "utf8") : Buffer.from(input.bytes);
  if (bytes.byteLength === 0) throw new AccountingError("E_CLI_ARGS", "document is empty");
  if (bytes.byteLength > 16 * 1024 * 1024) throw new AccountingError("E_CLI_ARGS", "document exceeds 16 MiB ingestion bound");
  const sourceSha256 = sha256Bytes(bytes);
  const text = input.extractedText ?? new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const extracted = deterministicExtract(text);
  const proposalId = input.id ?? newId();
  let attachment: Record<string, unknown> | null = null;
  if (await tableExists(driver, "attachments")) {
    const sealed = await store.sealAttachment({
      companyId,
      bookId: input.bookId,
      objType: "ai_proposal",
      objId: proposalId,
      filename,
      mimeType: input.mimeType ?? "application/octet-stream",
      bytes,
      source: input.sourceMailId ? "mail" : "upload",
      createdBy: input.createdBy ?? null,
    });
    attachment = (sealed.attachment as Record<string, unknown> | undefined) ?? null;
  }
  const brainEpisodes = input.brainPort
    ? await input.brainPort.recall(extracted.contactName ?? filename, { companyId, bookId: input.bookId, limit: 5 })
    : [];
  let providerResult: AiProposal | null = null;
  if (input.provider) {
    providerResult = await input.provider.propose({
      companyId,
      skill: "document-ingestion",
      sourceAttachmentId: attachment ? String(attachment.id) : null,
      sourceMailId: input.sourceMailId ?? null,
      input: { filename, mimeType: input.mimeType ?? "application/octet-stream", sourceSha256, text: text.slice(0, 8000) },
    });
  }
  const payload: Record<string, unknown> = {
    bookId: input.bookId,
    docType: extracted.docType,
    contactName: extracted.contactName,
    contactType: extracted.docType === "bill" ? "vendor" : "customer",
    sourceFilename: filename,
    sourceMimeType: input.mimeType ?? "application/octet-stream",
    sourceSha256,
    attachmentId: attachment ? String(attachment.id) : null,
    sourceMailId: input.sourceMailId ?? null,
    date: extracted.date,
    dueDate: extracted.dueDate,
    currency: extracted.currency,
    currencyId: input.currencyId ?? null,
    total: extracted.total,
    tax: extracted.tax,
    accountRef: extracted.accountRef,
    description: extracted.description,
    draftOnly: true,
    brainEpisodes: brainEpisodes.map((episode) => ({ id: episode.id, subject: episode.subject })),
    ...(providerResult ? { providerProposal: providerResult.proposedPayload } : {}),
    ...(providerResult
      ? { providerConfidence: { num: providerResult.confidenceNum.toString(), denom: providerResult.confidenceDenom.toString() } }
      : {}),
  };
  const proposal = await insertProposal(driver, {
    id: proposalId,
    companyId,
    bookId: input.bookId,
    skillName: "document-ingestion",
    sourceAttachmentId: attachment ? String(attachment.id) : null,
    sourceMailId: input.sourceMailId ?? null,
    confidenceNum: extracted.confidenceNumerator,
    confidenceDenom: extracted.confidenceDenominator,
    proposedPayload: payload,
    createdBy: input.createdBy ?? null,
  });
  return { proposal, attachment, sourceSha256 };
}

export async function autoCategorizeProposal(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    id?: string;
    companyId?: string;
    bookId: string;
    description: string;
    contactName?: string | null;
    amount?: string | number | bigint;
    createdBy?: string | null;
    brainPort?: BrainPort;
    provider?: AiProviderPort;
  },
): Promise<AiProposalRecord> {
  const companyId = input.companyId ?? "default";
  const scope = { companyId, bookId: input.bookId };
  await requireAiTables(driver);
  await assertBookScope(driver, scope);
  const description = requiredText(input.description, "description", 500);
  const accounts = await driver.query(
    `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND placeholder = ${ph(driver, 4)} AND account_type IN ('EXPENSE','INCOME','ASSET','LIABILITY') ORDER BY COALESCE(code, ''), name, id`,
    [companyId, input.bookId, boolParam(driver, false), boolParam(driver, false)],
  );
  if (accounts.length === 0) throw new AccountingError("E_CLI_ARGS", "no accounts available for categorization");
  const terms = description.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length >= 3);
  const episodes = input.brainPort ? await input.brainPort.recall(`${input.contactName ?? ""} ${description}`, { companyId, bookId: input.bookId, limit: 5 }) : [];
  let selected: Record<string, unknown> | null = null;
  let reason = "default fallback";
  let confidenceNum = 50n;
  for (const episode of episodes) {
    const text = `${episode.subject} ${episode.summary}`.toLowerCase();
    const match = /coded to\s+(?:account\s+)?([a-z0-9._-]+(?:\s+[a-z0-9._-]+)*)/i.exec(text);
    if (match) {
      const needle = match[1]!.trim().toLowerCase();
      const found = accounts.find(
        (account) =>
          String(account.code ?? "").toLowerCase() === needle ||
          String(account.name).toLowerCase() === needle ||
          String(account.name).toLowerCase().includes(needle),
      );
      if (found) {
        selected = found;
        reason = `brain episode ${episode.id}`;
        confidenceNum = 85n;
        break;
      }
    }
  }
  if (!selected) {
    let bestScore = 0;
    for (const account of accounts) {
      const haystack = `${String(account.code ?? "")} ${String(account.name)} ${String(account.description ?? "")}`.toLowerCase();
      const score = terms.filter((term) => haystack.includes(term)).length;
      if (score > bestScore) {
        bestScore = score;
        selected = account;
        reason = "description/account keyword match";
      }
    }
    if (selected && bestScore > 0) confidenceNum = 80n;
  }
  if (!selected) {
    selected = accounts.find((account) => String(account.account_type) === "EXPENSE") ?? accounts[0]!;
  }
  let providerResult: AiProposal | null = null;
  if (input.provider) {
    providerResult = await input.provider.propose({
      companyId,
      skill: "auto-categorization",
      input: { description, contactName: input.contactName ?? null, accounts: accounts.map((account) => ({ id: account.id, code: account.code, name: account.name })) },
    });
  }
  const payload: Record<string, unknown> = {
    bookId: input.bookId,
    description,
    contactName: input.contactName ?? null,
    accountId: String(selected.id),
    accountCode: selected.code == null ? null : String(selected.code),
    accountName: String(selected.name),
    confidence: { num: confidenceNum.toString(), denom: "100" },
    reason,
    brainEpisodes: episodes.map((episode) => ({ id: episode.id, subject: episode.subject })),
    draftOnly: true,
    ...(input.amount !== undefined ? { amount: String(input.amount) } : {}),
    ...(providerResult ? { providerProposal: providerResult.proposedPayload } : {}),
  };
  return insertProposal(driver, {
    ...(input.id ? { id: input.id } : {}),
    companyId,
    bookId: input.bookId,
    skillName: "auto-categorization",
    confidenceNum,
    confidenceDenom: 100n,
    proposedPayload: payload,
    createdBy: input.createdBy ?? null,
  });
}

export async function detectAnomalies(
  driver: StoreDriver,
  store: AccountingStore,
  input: { companyId?: string; bookId: string; asOf?: string; createdBy?: string | null },
): Promise<AiProposalRecord[]> {
  const companyId = input.companyId ?? "default";
  const scope = { companyId, bookId: input.bookId };
  await requireAiTables(driver);
  await assertBookScope(driver, scope);
  const invoices = await driver.query(
    `SELECT * FROM invoices WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND status IN ('posted','paid') ORDER BY issue_date, id`,
    [companyId, input.bookId],
  );
  const existingRows = await driver.query(
    `SELECT * FROM ai_proposals WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND skill_name = ${ph(driver, 3)}`,
    [companyId, input.bookId, "anomaly-detection"],
  );
  const existingFingerprints = new Set(
    existingRows
      .map((row) => parseJsonObject(row.proposed_payload_json))
      .map((payload) => (typeof payload.fingerprint === "string" ? payload.fingerprint : "")),
  );
  const proposals: AiProposalRecord[] = [];
  for (let i = 0; i < invoices.length; i += 1) {
    const left = invoices[i]!;
    for (let j = i + 1; j < invoices.length; j += 1) {
      const right = invoices[j]!;
      if (String(left.contact_id) !== String(right.contact_id)) continue;
      if (String(left.doc_type) !== String(right.doc_type)) continue;
      const leftTotal = parseRationalInput(`${left.total_num}/${left.total_denom}`, "total");
      const rightTotal = parseRationalInput(`${right.total_num}/${right.total_denom}`, "total");
      if (leftTotal.num * rightTotal.denom !== rightTotal.num * leftTotal.denom) continue;
      const leftDate = String(left.issue_date);
      const rightDate = String(right.issue_date);
      const days = Math.abs(Math.round((Date.parse(`${rightDate}T00:00:00Z`) - Date.parse(`${leftDate}T00:00:00Z`)) / 86_400_000));
      if (!Number.isFinite(days) || days > 3) continue;
      const fingerprint = sha256Text(`${companyId}|${input.bookId}|${left.id}|${right.id}`);
      if (existingFingerprints.has(fingerprint)) continue;
      const proposal = await insertProposal(driver, {
        companyId,
        bookId: input.bookId,
        skillName: "anomaly-detection",
        confidenceNum: 85n,
        confidenceDenom: 100n,
        proposedPayload: {
          bookId: input.bookId,
          kind: "possible_duplicate",
          fingerprint,
          invoiceIds: [String(left.id), String(right.id)],
          numbers: [String(left.number), String(right.number)],
          contactId: String(left.contact_id),
          total: wireRational(leftTotal),
          message: "Possible duplicate invoice/bill for the same contact and amount within 3 days",
          draftOnly: true,
        },
        createdBy: input.createdBy ?? null,
      });
      proposals.push(proposal);
      existingFingerprints.add(fingerprint);
    }
  }
  void store;
  return proposals;
}

export interface ApproveAiProposalInput {
  companyId?: string;
  bookId: string;
  proposalId: string;
  approvedBy: string;
  mfaVerified: boolean;
  mfaMethod?: string | null;
  authActive?: boolean;
  post?: boolean;
  actorRoles?: readonly string[];
  actorRole?: string | null;
  brainPort?: BrainPort;
}

async function proposalReplayResult(
  driver: StoreDriver,
  store: AccountingStore,
  scope: { companyId: string; bookId: string },
  proposal: AiProposalRecord,
): Promise<{ proposal: AiProposalRecord; invoice: Record<string, unknown> | null; transaction: Record<string, unknown> | null }> {
  const payload = parseJsonObject(proposal.proposedPayload);
  const invoiceId = proposal.resultingInvoiceId ?? (typeof payload.resultingInvoiceId === "string" ? payload.resultingInvoiceId : null);
  return {
    proposal,
    invoice: invoiceId ? ((await getInvoice(driver, { ...scope, id: invoiceId })) as unknown as Record<string, unknown>) : null,
    transaction: proposal.resultingTxId
      ? ((await store.getTransaction(proposal.resultingTxId, scope)) as unknown as Record<string, unknown> | null)
      : null,
  };
}

export async function approveAiProposal(
  driver: StoreDriver,
  store: AccountingStore,
  input: ApproveAiProposalInput,
): Promise<{ proposal: AiProposalRecord; invoice: Record<string, unknown> | null; transaction: Record<string, unknown> | null }> {
  const companyId = input.companyId ?? "default";
  const scope = { companyId, bookId: input.bookId };
  await requireAiTables(driver);
  await assertBookScope(driver, scope);
  const approvedBy = requiredText(input.approvedBy, "approvedBy", 128);
  const proposal = await getProposal(driver, { companyId, bookId: input.bookId, id: input.proposalId });
  const post = Boolean(input.post);
  if (proposal.status === "applied") {
    return proposalReplayResult(driver, store, scope, proposal);
  }
  if (proposal.status === "approved" && !post) {
    return proposalReplayResult(driver, store, scope, proposal);
  }
  if (proposal.status === "rejected") {
    throw new AccountingError("E_CLI_ARGS", "AI proposal is rejected and cannot be approved");
  }
  if (proposal.status !== "pending" && proposal.status !== "approved") {
    throw new AccountingError("E_CLI_ARGS", `AI proposal is ${proposal.status}; only pending/approved proposals can be approved`);
  }
  if (input.mfaVerified !== true) {
    throw new AccountingError("E_MFA_REQUIRED", "MFA verification is required to approve an AI proposal");
  }
  if (proposal.createdBy && proposal.createdBy === approvedBy) {
    throw new AccountingError("E_AUTH_DENIED", "separation of duties: proposal creator cannot approve the same proposal");
  }
  if (input.authActive && proposal.createdBy === null) {
    throw new AccountingError("E_AUTH_DENIED", "auth-active approval requires a recorded proposal creator for separation of duties");
  }
  if (post) {
    const roles = input.actorRoles ?? (input.actorRole ? [input.actorRole] : []);
    if (roles.length > 0 && !roles.some((role) => ["controller", "company_owner", "system_admin"].includes(role))) {
      throw new AccountingError("E_AUTH_DENIED", "posting an AI proposal requires controller, company_owner or system_admin role");
    }
    if (roles.length === 0) {
      throw new AccountingError("E_AUTH_DENIED", "posting an AI proposal requires an explicit controller/company_owner/system_admin role");
    }
  }
  // Hash the immutable pre-approval payload before any side effect.
  const originalPayload = proposal.proposedPayload;
  const proposalHash = sha256Text(stableStringify(originalPayload));
  const claimToken = `claim:${newId()}`;
  const claimTime = new Date().toISOString();
  let claimResult;
  if (proposal.status === "pending") {
    claimResult = await driver.execute(
      `UPDATE ai_proposals SET reviewed_by = ${ph(driver, 1)}, reviewed_at = ${ph(driver, 2)} WHERE id = ${ph(driver, 3)} AND company_id = ${ph(driver, 4)} AND book_id = ${ph(driver, 5)} AND status = ${ph(driver, 6)} AND reviewed_by IS NULL`,
      [claimToken, claimTime, proposal.id, companyId, input.bookId, "pending"],
    );
  } else if (proposal.reviewedBy === null) {
    claimResult = await driver.execute(
      `UPDATE ai_proposals SET reviewed_by = ${ph(driver, 1)}, reviewed_at = ${ph(driver, 2)} WHERE id = ${ph(driver, 3)} AND company_id = ${ph(driver, 4)} AND book_id = ${ph(driver, 5)} AND status = ${ph(driver, 6)} AND reviewed_by IS NULL`,
      [claimToken, claimTime, proposal.id, companyId, input.bookId, "approved"],
    );
  } else {
    claimResult = await driver.execute(
      `UPDATE ai_proposals SET reviewed_by = ${ph(driver, 1)}, reviewed_at = ${ph(driver, 2)} WHERE id = ${ph(driver, 3)} AND company_id = ${ph(driver, 4)} AND book_id = ${ph(driver, 5)} AND status = ${ph(driver, 6)} AND reviewed_by = ${ph(driver, 7)}`,
      [claimToken, claimTime, proposal.id, companyId, input.bookId, "approved", proposal.reviewedBy],
    );
  }
  if (claimResult.affectedRows === 0) {
    throw new AccountingError("E_CONFLICT", "AI proposal was claimed, reviewed or changed concurrently");
  }
  let invoiceRecord: Record<string, unknown> | null = null;
  let transactionRecord: Record<string, unknown> | null = null;
  let resultingTxId: string | null = null;
  let resultingInvoiceId: string | null = proposal.resultingInvoiceId
    ?? (typeof originalPayload.resultingInvoiceId === "string" ? originalPayload.resultingInvoiceId : null);
  let nextStatus: "approved" | "applied" = "approved";
  try {
    if (proposal.skillName === "document-ingestion") {
      if (proposal.status === "approved") {
        // Explicit approved -> applied posting transition for a proposal that
        // was previously approved without posting.
        if (!resultingInvoiceId) {
          throw new AccountingError("E_CLI_ARGS", "approved AI proposal has no resulting invoice to post");
        }
        let invoice = await getInvoice(driver, { ...scope, id: resultingInvoiceId });
        if (invoice.status === "draft" || invoice.status === "pending_approval") {
          invoice = await approveInvoice(driver, store, { ...scope, id: invoice.id, approvedBy });
        }
        if (invoice.status === "approved") {
          const posted = await postInvoice(driver, store, {
            ...scope,
            id: invoice.id,
            postedBy: approvedBy,
            ...(input.actorRoles ? { actorRoles: input.actorRoles } : {}),
            ...(input.actorRole ? { actorRole: input.actorRole } : {}),
          });
          invoice = posted.invoice;
          transactionRecord = (posted.transaction as unknown as Record<string, unknown> | null) ?? null;
          resultingTxId = posted.transaction?.id ?? invoice.glTxId;
        } else if (invoice.status === "posted" || invoice.status === "paid") {
          resultingTxId = invoice.glTxId;
          transactionRecord = invoice.glTxId
            ? ((await store.getTransaction(invoice.glTxId, scope)) as unknown as Record<string, unknown> | null)
            : null;
        } else {
          throw new AccountingError("E_CLI_ARGS", `invoice "${invoice.number}" is ${invoice.status} and cannot be posted`);
        }
        invoiceRecord = invoice as unknown as Record<string, unknown>;
        resultingInvoiceId = invoice.id;
        nextStatus = "applied";
      } else {
        const docType = originalPayload.docType === "invoice" ? "invoice" : "bill";
        const contactName = requiredText(originalPayload.contactName, "proposal contactName", 200);
        const totalRaw = originalPayload.total;
        if (totalRaw === null || totalRaw === undefined) {
          throw new AccountingError("E_CLI_ARGS", "document proposal has no extracted total; cannot create a draft");
        }
        const total = parseRationalInput(totalRaw as string, "proposal total");
        if (total.num <= 0n) throw new AccountingError("E_CLI_ARGS", "document proposal total must be positive");
        const tax = originalPayload.tax ? parseRationalInput(originalPayload.tax as string, "proposal tax") : { num: 0n, denom: 1n };
        if (tax.num < 0n) throw new AccountingError("E_CLI_ARGS", "document proposal tax must not be negative");
        let subtotal: { num: bigint; denom: bigint };
        if (originalPayload.subtotal !== undefined && originalPayload.subtotal !== null && originalPayload.subtotal !== "") {
          subtotal = parseRationalInput(originalPayload.subtotal as string, "proposal subtotal");
          if (compareRational(rationalAdd(subtotal, tax), total) !== 0) {
            throw new AccountingError("E_CLI_ARGS", "proposal subtotal + tax must equal total");
          }
          if (subtotal.num <= 0n) throw new AccountingError("E_CLI_ARGS", "proposal subtotal must be positive");
        } else {
          if (compareRational(total, tax) <= 0) {
            throw new AccountingError("E_CLI_ARGS", "proposal total must exceed tax so subtotal = total - tax is positive");
          }
          subtotal = rationalSub(total, tax);
        }
        const issueDate = typeof originalPayload.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(originalPayload.date)
          ? originalPayload.date
          : new Date().toISOString().slice(0, 10);
        const dueDate = typeof originalPayload.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(originalPayload.dueDate)
          ? originalPayload.dueDate
          : issueDate;
        let currencyId: string;
        if (typeof originalPayload.currencyId === "string" && originalPayload.currencyId) {
          currencyId = originalPayload.currencyId;
        } else if (typeof originalPayload.currency === "string" && originalPayload.currency) {
          const rows = await driver.query(
            `SELECT id FROM commodities WHERE company_id = ${ph(driver, 1)} AND namespace = ${ph(driver, 2)} AND mnemonic = ${ph(driver, 3)} LIMIT 1`,
            [companyId, "CURRENCY", originalPayload.currency.toUpperCase()],
          );
          if (!rows[0]) throw new AccountingError("E_CLI_ARGS", `proposal currency "${originalPayload.currency}" not found`);
          currencyId = String(rows[0].id);
        } else {
          const base = await store.getDefaultCommodity(companyId);
          currencyId = base.id;
        }
        let contactId: string;
        if (docType === "bill") {
          const vendors = (await listVendors(driver, { companyId, bookId: input.bookId })).filter((vendor) => vendor.name.toLowerCase() === contactName.toLowerCase());
          contactId = vendors[0]
            ? vendors[0].id
            : (await createVendor(driver, store, { companyId, bookId: input.bookId, name: contactName, is1099: false })).id;
        } else {
          const existing = await driver.query(
            `SELECT id FROM customers WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND lower(name) = lower(${ph(driver, 3)}) LIMIT 1`,
            [companyId, input.bookId, contactName],
          );
          contactId = existing[0]
            ? String(existing[0].id)
            : (await createCustomer(driver, store, { companyId, bookId: input.bookId, name: contactName })).id;
        }
        const account = await resolveAccountReference(
          driver,
          scope,
          typeof originalPayload.accountRef === "string" ? originalPayload.accountRef : null,
          docType === "bill" ? "EXPENSE" : "INCOME",
        );
        const invoiceNumber = `AI-${proposal.id.slice(0, 8)}`;
        const created = await createInvoice(driver, store, {
          companyId,
          bookId: input.bookId,
          docType,
          number: invoiceNumber,
          contactId,
          issueDate,
          dueDate,
          currencyId,
          memo: typeof originalPayload.sourceFilename === "string" ? `Ingested ${originalPayload.sourceFilename}` : "AI ingested document",
          lines: [
            {
              description: typeof originalPayload.description === "string" && originalPayload.description ? originalPayload.description : `AI ingested ${docType}`,
              accountId: String(account.id),
              quantity: "1",
              unitPrice: wireRational(subtotal) as unknown as string,
              taxAmount: wireRational(tax) as unknown as string,
            },
          ],
          createdBy: proposal.createdBy ?? "ai-ingestion",
          idempotencyKey: `ai-proposal:${proposal.id}:invoice`,
        });
        let invoice = created.invoice;
        if (invoice.status === "draft" || invoice.status === "pending_approval") {
          invoice = await approveInvoice(driver, store, { companyId, bookId: input.bookId, id: invoice.id, approvedBy });
        }
        if (post) {
          const posted = await postInvoice(driver, store, {
            companyId,
            bookId: input.bookId,
            id: invoice.id,
            postedBy: approvedBy,
            ...(input.actorRoles ? { actorRoles: input.actorRoles } : {}),
            ...(input.actorRole ? { actorRole: input.actorRole } : {}),
          });
          invoice = posted.invoice;
          transactionRecord = (posted.transaction as unknown as Record<string, unknown> | null) ?? null;
          resultingTxId = posted.transaction?.id ?? invoice.glTxId;
          nextStatus = "applied";
        }
        invoiceRecord = invoice as unknown as Record<string, unknown>;
        resultingInvoiceId = invoice.id;
      }
    } else {
      nextStatus = "approved";
    }
    const finalNow = new Date().toISOString();
    const hasWorm = await store.hasWormSchema();
    let strict = false;
    await driver.withTransaction(async (tx) => {
      const updated = await tx.execute(
        `UPDATE ai_proposals SET status = ${ph(tx, 1)}, reviewed_by = ${ph(tx, 2)}, reviewed_at = ${ph(tx, 3)}, resulting_tx_id = ${ph(tx, 4)}, resulting_invoice_id = ${ph(tx, 5)} WHERE id = ${ph(tx, 6)} AND company_id = ${ph(tx, 7)} AND book_id = ${ph(tx, 8)} AND reviewed_by = ${ph(tx, 9)}`,
        [nextStatus, approvedBy, finalNow, resultingTxId, resultingInvoiceId, proposal.id, companyId, input.bookId, claimToken],
      );
      if (updated.affectedRows === 0) {
        throw new AccountingError("E_CONFLICT", "AI proposal claim was lost before sealing");
      }
      const ev = await appendWormEventSafe(store, tx, {
        companyId,
        bookId: input.bookId,
        eventType: "ai.decision_sealed",
        objId: proposal.id,
        payload: {
          proposalId: proposal.id,
          skill: proposal.skillName,
          model: "deterministic-offline",
          skillVersion: "1",
          sourceAttachmentSha256: typeof originalPayload.sourceSha256 === "string" ? originalPayload.sourceSha256 : null,
          sourceAttachmentId: proposal.sourceAttachmentId,
          proposalHash,
          humanEdits: proposal.skillName === "document-ingestion" ? { approvedBy, post } : null,
          approver: approvedBy,
          mfaVerified: input.mfaVerified === true,
          ...(input.mfaMethod ? { mfaMethod: input.mfaMethod } : {}),
          action: nextStatus,
          resultingTxId,
          resultingInvoiceId,
        },
        actor: approvedBy,
        occurredAt: finalNow,
      }, hasWorm);
      if (ev?.strict) strict = true;
    });
    if (strict) await flushIfStrict(store, strict, companyId, input.bookId);
  } catch (error) {
    // Release the claim so a failed side effect does not leave the proposal
    // permanently claimed; any created invoice replays idempotently on retry.
    try {
      if (proposal.status === "pending") {
        await driver.execute(
          `UPDATE ai_proposals SET reviewed_by = NULL, reviewed_at = NULL WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)} AND status = ${ph(driver, 4)} AND reviewed_by = ${ph(driver, 5)}`,
          [proposal.id, companyId, input.bookId, "pending", claimToken],
        );
      } else if (proposal.reviewedBy === null) {
        await driver.execute(
          `UPDATE ai_proposals SET reviewed_by = NULL, reviewed_at = ${ph(driver, 1)} WHERE id = ${ph(driver, 2)} AND company_id = ${ph(driver, 3)} AND book_id = ${ph(driver, 4)} AND status = ${ph(driver, 5)} AND reviewed_by = ${ph(driver, 6)}`,
          [proposal.reviewedAt, proposal.id, companyId, input.bookId, "approved", claimToken],
        );
      } else {
        await driver.execute(
          `UPDATE ai_proposals SET reviewed_by = ${ph(driver, 1)}, reviewed_at = ${ph(driver, 2)} WHERE id = ${ph(driver, 3)} AND company_id = ${ph(driver, 4)} AND book_id = ${ph(driver, 5)} AND status = ${ph(driver, 6)} AND reviewed_by = ${ph(driver, 7)}`,
          [proposal.reviewedBy, proposal.reviewedAt, proposal.id, companyId, input.bookId, "approved", claimToken],
        );
      }
    } catch {
      // preserve original failure
    }
    throw error;
  }
  return {
    proposal: await getProposal(driver, { companyId, bookId: input.bookId, id: proposal.id }),
    invoice: invoiceRecord,
    transaction: transactionRecord,
  };
}

export async function rejectAiProposal(
  driver: StoreDriver,
  input: { companyId?: string; bookId: string; id: string; reviewedBy: string },
): Promise<AiProposalRecord> {
  const companyId = input.companyId ?? "default";
  await requireAiTables(driver);
  await assertBookScope(driver, { companyId, bookId: input.bookId });
  const reviewedBy = requiredText(input.reviewedBy, "reviewedBy", 128);
  const proposal = await getProposal(driver, { companyId, bookId: input.bookId, id: input.id });
  if (proposal.status !== "pending") throw new AccountingError("E_CLI_ARGS", `AI proposal is ${proposal.status}; only pending proposals can be rejected`);
  const now = new Date().toISOString();
  const result = await driver.execute(
    `UPDATE ai_proposals SET status = ${ph(driver, 1)}, reviewed_by = ${ph(driver, 2)}, reviewed_at = ${ph(driver, 3)} WHERE id = ${ph(driver, 4)} AND company_id = ${ph(driver, 5)} AND book_id = ${ph(driver, 6)} AND status = ${ph(driver, 7)} AND reviewed_by IS NULL`,
    ["rejected", reviewedBy, now, proposal.id, companyId, input.bookId, "pending"],
  );
  if (result.affectedRows === 0) {
    throw new AccountingError("E_CONFLICT", "AI proposal changed concurrently or is being reviewed");
  }
  return getProposal(driver, { companyId, bookId: input.bookId, id: proposal.id });
}

// --------------------------------------------------------------- mail adapter
function parseMailbox(raw: string): { name?: string; address: string } {
  const text = String(raw ?? "").trim();
  if (text.length === 0 || text.length > 500 || CONTROL_CHARS_RE.test(text)) {
    throw new AccountingError("E_CLI_ARGS", `invalid email mailbox "${raw}"`);
  }
  const match = /^(?:"?([^"<]*)"?)\s*<([^<>\s]+)>$/.exec(text);
  const address = (match ? match[2]! : text).trim();
  if (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    throw new AccountingError("E_CLI_ARGS", `invalid email address "${raw}"`);
  }
  const name = match?.[1]?.trim();
  if (name && (name.length > 200 || CONTROL_CHARS_RE.test(name))) {
    throw new AccountingError("E_CLI_ARGS", "invalid mailbox display name");
  }
  return name ? { name, address } : { address };
}

/**
 * Adapt the upstream @shing.wong/sure-mail-model programmatic MailPort to the
 * accounting MailPort contract. sure-mail-model is imported lazily inside the
 * factory only when mail integration is explicitly constructed.
 */
export async function createSureMailModelAdapter(
  port: SureMailModelPort,
  options: { accountId?: string | null; defaultFolder?: string | null; limit?: number } = {},
): Promise<MailPort> {
  const model = await loadSureMailModelModule<{ MAIL_PORT_CONTRACT?: unknown }>();
  if (model.MAIL_PORT_CONTRACT !== "mail-port.v1") {
    throw new AccountingError("E_MAIL_DISABLED", `unsupported sure-mail-model contract ${String(model.MAIL_PORT_CONTRACT)}`);
  }
  const limit = options.limit ?? 50;
  return {
    async send(message: OutboundMail): Promise<{ messageId: string }> {
      const from = parseMailbox(message.from);
      const to = message.to.split(",").map((item) => parseMailbox(item));
      if (to.length === 0) throw new AccountingError("E_CLI_ARGS", "email recipient is required");
      const subject = assertSafeMailHeader(message.subject, "subject", 500);
      if (typeof message.text !== "string") throw new AccountingError("E_CLI_ARGS", "email body must be text");
      const attachments = message.attachments ?? [];
      if (attachments.length > MAX_MAIL_ATTACHMENTS) {
        throw new AccountingError("E_CLI_ARGS", `email exceeds ${MAX_MAIL_ATTACHMENTS} attachments`);
      }
      const outbound: OutboundMessage = {
        ...(options.accountId ? { accountId: options.accountId } : {}),
        from,
        to,
        subject,
        text: message.text,
        attachments: attachments.map((attachment) => {
          const filename = assertSafeMailHeader(attachment.filename, "attachment.filename", 255);
          if (!filename) throw new AccountingError("E_CLI_ARGS", "attachment.filename is required");
          const contentType = assertSafeMailHeader(attachment.mimeType, "attachment.mimeType", 200);
          if (!contentType) throw new AccountingError("E_CLI_ARGS", "attachment.mimeType is required");
          const bytes = decodeAttachmentBase64(attachment.contentBase64, `attachment "${filename}"`);
          return { filename, contentType, bytes: new Uint8Array(bytes) };
        }),
      };
      const result = await port.sendOutbound(outbound);
      return { messageId: result.messageId };
    },
    async ingest(): Promise<InboundMail[]> {
      const summaries = await port.listInbound({
        accountId: options.accountId ?? null,
        folder: options.defaultFolder ?? null,
        hasAttachments: true,
        limit,
      });
      const result: InboundMail[] = [];
      for (const summary of summaries) {
        if (result.length >= 100) break;
        const message = await port.getInbound(summary.id, summary.accountId);
        if (!message || message.attachments.length === 0) continue;
        if (message.attachments.length > MAX_MAIL_ATTACHMENTS) {
          throw new AccountingError("E_CLI_ARGS", `inbound message exceeds ${MAX_MAIL_ATTACHMENTS} attachments`);
        }
        const attachments = await port.readInboundAttachments(message.id, message.accountId);
        if (attachments.length > MAX_MAIL_ATTACHMENTS) {
          throw new AccountingError("E_CLI_ARGS", `inbound message exceeds ${MAX_MAIL_ATTACHMENTS} attachments`);
        }
        result.push({
          id: message.id,
          from: message.from
            ? (() => {
                const rendered = message.from.name ? `${message.from.name} <${message.from.address}>` : message.from.address;
                parseMailbox(rendered);
                return rendered;
              })()
            : "",
          subject: assertSafeMailHeader(message.subject ?? "", "inbound subject", 500),
          receivedAt: new Date(message.date ?? message.internalDate ?? 0).toISOString(),
          attachments: attachments.map((attachment) => {
            if (!attachment.bytes || attachment.bytes.byteLength > MAX_MAIL_ATTACHMENT_BYTES) {
              throw new AccountingError("E_CLI_ARGS", `inbound attachment "${attachment.filename}" exceeds the 16 MiB attachment bound`);
            }
            const bytes = Buffer.from(attachment.bytes);
            const filename = assertSafeMailHeader(attachment.filename, "attachment.filename", 255);
            const mimeType = assertSafeMailHeader(attachment.contentType, "attachment.mimeType", 200);
            return {
              filename,
              mimeType,
              contentBase64: bytes.toString("base64"),
              sha256: sha256Bytes(bytes),
            };
          }),
        });
      }
      return result;
    },
  };
}

/** Offline filesystem outbox adapter (no SMTP/IMAP code); explicit opt-in only. */
export function createOutboxMailPort(directory: string): MailPort & { outboxDir: string; sentFiles: string[] } {
  const outboxDir = resolve(directory);
  mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
  const sentFiles: string[] = [];
  return {
    outboxDir,
    sentFiles,
    async send(message: OutboundMail): Promise<{ messageId: string }> {
      const from = parseMailbox(message.from);
      const recipients = message.to.split(",").map((item) => parseMailbox(item));
      if (recipients.length === 0) throw new AccountingError("E_CLI_ARGS", "email recipient is required");
      const subject = assertSafeMailHeader(message.subject, "subject", 500);
      if (typeof message.text !== "string") throw new AccountingError("E_CLI_ARGS", "email body must be text");
      const attachments = (message.attachments ?? []).map((attachment) => {
        const filename = assertSafeMailHeader(attachment.filename, "attachment.filename", 255);
        const mimeType = assertSafeMailHeader(attachment.mimeType, "attachment.mimeType", 200);
        decodeAttachmentBase64(attachment.contentBase64, `attachment "${filename}"`);
        return { ...attachment, filename, mimeType };
      });
      if (attachments.length > MAX_MAIL_ATTACHMENTS) {
        throw new AccountingError("E_CLI_ARGS", `email exceeds ${MAX_MAIL_ATTACHMENTS} attachments`);
      }
      const messageId = newId();
      const record = {
        messageId,
        queuedAt: new Date().toISOString(),
        ...message,
        from: from.name ? `${from.name} <${from.address}>` : from.address,
        to: recipients.map((item) => (item.name ? `${item.name} <${item.address}>` : item.address)).join(", "),
        subject,
        attachments,
      };
      const target = join(outboxDir, `${messageId}.json`);
      const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, target);
      sentFiles.push(target);
      return { messageId };
    },
    async ingest(): Promise<InboundMail[]> {
      const inboxDir = join(outboxDir, "inbound");
      if (!existsSync(inboxDir)) return [];
      const directoryInfo = lstatSync(inboxDir);
      if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
        throw new AccountingError("E_CLI_ARGS", "mail inbound directory must be a regular non-symlink directory");
      }
      const files = readdirSync(inboxDir).filter((name) => name.endsWith(".json")).sort();
      if (files.length > 100) throw new AccountingError("E_CLI_ARGS", "mail inbound directory exceeds 100 messages");
      const result: InboundMail[] = [];
      for (const file of files) {
        const fullPath = join(inboxDir, file);
        assertRegularFileWithin(fullPath, 16 * 1024 * 1024, `mail inbound file "${file}"`);
        try {
          const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as InboundMail;
          if (parsed && typeof parsed === "object" && Array.isArray(parsed.attachments)) {
            if (parsed.attachments.length > MAX_MAIL_ATTACHMENTS) {
              throw new AccountingError("E_CLI_ARGS", `mail "${file}" exceeds ${MAX_MAIL_ATTACHMENTS} attachments`);
            }
            for (const attachment of parsed.attachments) {
              assertSafeMailHeader(attachment.filename, "attachment.filename", 255);
              assertSafeMailHeader(attachment.mimeType, "attachment.mimeType", 200);
              decodeAttachmentBase64(attachment.contentBase64, `attachment "${attachment.filename}"`);
            }
            result.push(parsed);
          }
        } catch (error) {
          if (error instanceof AccountingError) throw error;
          // ignore malformed offline fixture files
        }
      }
      return result;
    },
  };
}

export function mailPortFromEnv(env: NodeJS.ProcessEnv = process.env): MailPort | null {
  if (env.SURE_ACCOUNTING_MAIL_ENABLED !== "1") return null;
  const outbox = env.SURE_ACCOUNTING_MAIL_OUTBOX_DIR;
  if (outbox && outbox.trim().length > 0) return createOutboxMailPort(outbox);
  return null;
}

export async function ingestMailInbox(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    companyId?: string;
    bookId: string;
    mailPort: MailPort;
    createdBy?: string | null;
    brainPort?: BrainPort;
    provider?: AiProviderPort;
    currencyId?: string | null;
  },
): Promise<{ messages: number; proposals: AiProposalRecord[] }> {
  const companyId = input.companyId ?? "default";
  const inbound = await input.mailPort.ingest();
  if (inbound.length > 100) throw new AccountingError("E_CLI_ARGS", "inbound mail exceeds 100 messages");
  const proposals: AiProposalRecord[] = [];
  let messageCount = 0;
  for (const mail of inbound) {
    if (!Array.isArray(mail.attachments) || mail.attachments.length === 0) continue;
    if (mail.attachments.length > MAX_MAIL_ATTACHMENTS) {
      throw new AccountingError("E_CLI_ARGS", `inbound message "${mail.id}" exceeds ${MAX_MAIL_ATTACHMENTS} attachments`);
    }
    messageCount += 1;
    for (const attachment of mail.attachments) {
      if (!/^[0-9a-f]{64}$/.test(attachment.sha256)) {
        throw new AccountingError("E_CLI_ARGS", `inbound attachment "${attachment.filename}" has an invalid sha256`);
      }
      const filename = assertSafeMailHeader(attachment.filename, "attachment.filename", 255);
      if (!filename) throw new AccountingError("E_CLI_ARGS", "inbound attachment filename is required");
      const mimeType = assertSafeMailHeader(attachment.mimeType, "attachment.mimeType", 200) || "application/octet-stream";
      const bytes = decodeAttachmentBase64(attachment.contentBase64, `inbound attachment "${filename}"`);
      const computed = sha256Bytes(bytes);
      if (computed !== attachment.sha256) {
        throw new AccountingError("E_CLI_ARGS", `inbound attachment "${filename}" sha256 mismatch`);
      }
      const { proposal } = await ingestDocument(driver, store, {
        companyId,
        bookId: input.bookId,
        filename,
        mimeType,
        bytes,
        sourceMailId: mail.id,
        createdBy: input.createdBy ?? null,
        ...(input.brainPort ? { brainPort: input.brainPort } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.currencyId ? { currencyId: input.currencyId } : {}),
      });
      proposals.push(proposal);
    }
  }
  return { messages: messageCount, proposals };
}

export interface EmailInvoiceInput {
  companyId?: string;
  bookId: string;
  invoiceId: string;
  from: string;
  to: string;
  subject?: string;
  body?: string;
  mailPort?: MailPort | null;
  actorRoles?: readonly string[];
  includePaymentLink?: boolean;
  paymentLinkProvider?: InvoicePaymentLinkProvider | null;
}

interface PreparedEmailInvoice {
  readonly mailPort: MailPort | undefined;
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly invoiceStatus: string;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly attachmentFilename: string;
  readonly attachmentBytes: Buffer;
  readonly attachmentSha256: string;
  readonly recipientCount: number;
  readonly customerName: string;
  readonly companyId: string;
  readonly bookId: string;
  readonly includePaymentLink: boolean;
  readonly paymentLinkProviderConfigured: boolean;
  readonly paymentLink: InvoicePaymentLinkResult | null;
}

async function prepareEmailInvoice(
  driver: StoreDriver,
  store: AccountingStore,
  input: EmailInvoiceInput,
  planOnly = false,
): Promise<PreparedEmailInvoice> {
  void store;
  const companyId = input.companyId ?? "default";
  const scope = { companyId, bookId: input.bookId };
  const invoice = await getInvoice(driver, { ...scope, id: input.invoiceId });
  if (invoice.docType !== "invoice") {
    throw new AccountingError("E_CLI_ARGS", "only AR invoices can be emailed");
  }
  if (invoice.status === "draft" || invoice.status === "voided" || invoice.status === "pending_approval") {
    throw new AccountingError("E_CLI_ARGS", `invoice "${invoice.number}" must be approved or posted before emailing`);
  }
  if (input.includePaymentLink === true && !input.paymentLinkProvider) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "invoice email --include-payment-link requires a configured paymentLinkProvider",
    );
  }
  let mailPort: MailPort | undefined;
  if (planOnly) {
    const configured = Boolean(input.mailPort) ||
      (process.env.SURE_ACCOUNTING_MAIL_ENABLED === "1" &&
        typeof process.env.SURE_ACCOUNTING_MAIL_OUTBOX_DIR === "string" &&
        process.env.SURE_ACCOUNTING_MAIL_OUTBOX_DIR.trim().length > 0);
    if (!configured) {
      throw new AccountingError(
        "E_MAIL_DISABLED",
        "invoice emailing requires an injected MailPort or SURE_ACCOUNTING_MAIL_ENABLED=1 with SURE_ACCOUNTING_MAIL_OUTBOX_DIR configured",
      );
    }
    mailPort = input.mailPort ?? undefined;
  } else {
    mailPort = input.mailPort ?? mailPortFromEnv() ?? undefined;
    if (!mailPort) {
      throw new AccountingError(
        "E_MAIL_DISABLED",
        "invoice emailing requires an injected MailPort or SURE_ACCOUNTING_MAIL_ENABLED=1 with SURE_ACCOUNTING_MAIL_OUTBOX_DIR configured",
      );
    }
  }
  const from = assertSafeMailHeader(input.from, "from", 254);
  const to = assertSafeMailHeader(input.to, "to", 1000);
  parseMailbox(from);
  const recipients = to.split(",").map((item) => parseMailbox(item));
  if (recipients.length === 0 || recipients.length > 20) {
    throw new AccountingError("E_CLI_ARGS", "email requires 1..20 recipients");
  }
  const contact = invoice.contactId;
  const customerRows = await driver.query(
    `SELECT name, email FROM customers WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} AND book_id = ${ph(driver, 3)}`,
    [contact, companyId, input.bookId],
  );
  const customerName = String(customerRows[0]?.name ?? "Customer");
  const customerEmail = customerRows[0]?.email == null ? null : String(customerRows[0].email).trim().toLowerCase();
  const controllerPlus =
    !input.actorRoles ||
    input.actorRoles.length === 0 ||
    input.actorRoles.some((role) => ["controller", "company_owner", "system_admin"].includes(role));
  if (!controllerPlus) {
    for (const recipient of recipients) {
      if (!customerEmail || recipient.address.toLowerCase() !== customerEmail) {
        throw new AccountingError(
          "E_AUTH_DENIED",
          "only controller/company_owner or system_admin may email recipients other than the customer's registered email",
        );
      }
    }
  }
  const subject = assertSafeMailHeader(
    optionalSafeHeader(input.subject, "subject", 500) ?? `Invoice ${invoice.number}`,
    "subject",
    500,
  );
  const lines = invoice.entries
    .map((line) => `- ${line.description}: ${line.amount.num}/${line.amount.denom}`)
    .join("\n");
  const includePaymentLink = input.includePaymentLink === true;
  const paymentLinkProviderConfigured = Boolean(input.paymentLinkProvider);
  let paymentLink: InvoicePaymentLinkResult | null = null;
  if (includePaymentLink) {
    if (!input.paymentLinkProvider) {
      throw new AccountingError(
        "E_CLI_ARGS",
        "invoice email --include-payment-link requires a configured paymentLinkProvider",
      );
    }
    if (!planOnly) {
      const currencyRows = await driver.query(
        `SELECT mnemonic FROM commodities WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)} LIMIT 1`,
        [invoice.currencyId, companyId],
      );
      const currencyMnemonic = String(currencyRows[0]?.mnemonic ?? "USD").toUpperCase();
      const paymentRows = await driver.query(
        `SELECT p.amount_num, p.amount_denom FROM invoice_payments p JOIN transactions t ON t.id = p.gl_tx_id AND t.company_id = p.company_id AND t.book_id = p.book_id AND t.status = 'posted' WHERE p.invoice_id = ${ph(driver, 1)} AND p.company_id = ${ph(driver, 2)} AND p.book_id = ${ph(driver, 3)}`,
        [invoice.id, companyId, input.bookId],
      );
      let paid = { num: 0n, denom: 1n };
      for (const row of paymentRows) {
        paid = rationalAdd(paid, {
          num: BigInt(String(row.amount_num ?? 0)),
          denom: BigInt(String(row.amount_denom ?? 1)),
        });
      }
      const balanceDue = rationalSub(invoice.total, paid);
      const amountDue = balanceDue.num > 0n ? balanceDue : { num: 0n, denom: 1n };
      const rawLink = await input.paymentLinkProvider.resolveInvoicePaymentLink({
        companyId,
        bookId: input.bookId,
        invoiceId: invoice.id,
        invoiceNumber: invoice.number,
        customerId: invoice.contactId,
        amountDue: { num: amountDue.num, denom: amountDue.denom },
        currency: currencyMnemonic,
      });
      if (rawLink !== null && rawLink !== undefined) {
        try {
          paymentLink = validateInvoicePaymentLinkResult(rawLink);
        } catch (error) {
          const message = error instanceof Error ? error.message.replace(/^E_REPORT_GUARD:\s*/, "") : "invalid payment link";
          throw new AccountingError("E_REPORT_GUARD", message);
        }
      }
    }
  }
  const baseText =
    input.body ??
    `Dear ${customerName},\n\nPlease find invoice ${invoice.number} dated ${invoice.issueDate}, due ${invoice.dueDate}.\n\n${lines}\n\nTotal: ${invoice.total.num}/${invoice.total.denom} (tax ${invoice.tax.num}/${invoice.tax.denom})\n\nThank you.`;
  if (typeof baseText !== "string") throw new AccountingError("E_CLI_ARGS", "email body must be text");
  const qrDisplay = paymentLink ? (paymentLink.qrText ?? paymentLink.qrPayload ?? null) : null;
  const linkText = paymentLink ? `\n\n${paymentLink.label ?? "Pay Online"}: ${paymentLink.url}${qrDisplay ? `\nPayment QR: ${qrDisplay}` : ""}` : "";
  const text = `${baseText}${linkText}`;
  const attachmentFilename = `invoice-${invoice.number.replace(/[^A-Za-z0-9._-]/g, "_")}.txt`;
  const attachmentText = `Invoice ${invoice.number}\nCustomer: ${customerName}\nIssue date: ${invoice.issueDate}\nDue date: ${invoice.dueDate}\n\n${lines}\n\nSubtotal: ${invoice.subtotal.num}/${invoice.subtotal.denom}\nTax: ${invoice.tax.num}/${invoice.tax.denom}\nTotal: ${invoice.total.num}/${invoice.total.denom}\n${linkText ? `${linkText}\n` : ""}`;
  const attachmentBytes = Buffer.from(attachmentText, "utf8");
  const attachmentSha256 = sha256Bytes(attachmentBytes);
  return {
    mailPort,
    invoiceId: invoice.id,
    invoiceNumber: invoice.number,
    invoiceStatus: invoice.status,
    from,
    to,
    subject,
    text,
    attachmentFilename,
    attachmentBytes,
    attachmentSha256,
    recipientCount: recipients.length,
    customerName,
    companyId,
    bookId: input.bookId,
    includePaymentLink,
    paymentLinkProviderConfigured,
    paymentLink,
  };
}

/** Pure plan builder for invoice.email --dry-run (never sends mail or writes WORM). */
export async function planEmailInvoice(
  store: AccountingStore,
  input: EmailInvoiceInput,
): Promise<{
  invoiceId: string;
  invoiceNumber: string;
  invoiceStatus: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  attachmentFilename: string;
  attachmentSha256: string;
  recipientCount: number;
  includePaymentLink: boolean;
  paymentLinkProviderConfigured: boolean;
  paymentLink: InvoicePaymentLinkResult | null;
}> {
  const prepared = await prepareEmailInvoice(store.driver, store, input, true);
  return {
    invoiceId: prepared.invoiceId,
    invoiceNumber: prepared.invoiceNumber,
    invoiceStatus: prepared.invoiceStatus,
    from: prepared.from,
    to: prepared.to,
    subject: prepared.subject,
    text: prepared.text,
    attachmentFilename: prepared.attachmentFilename,
    attachmentSha256: prepared.attachmentSha256,
    recipientCount: prepared.recipientCount,
    includePaymentLink: prepared.includePaymentLink,
    paymentLinkProviderConfigured: prepared.paymentLinkProviderConfigured,
    paymentLink: null,
  };
}

export async function emailInvoice(
  driver: StoreDriver,
  store: AccountingStore,
  input: EmailInvoiceInput,
): Promise<{ messageId: string; to: string; subject: string; attachmentSha256: string; invoiceStatus: string }> {
  const prepared = await prepareEmailInvoice(driver, store, input);
  if (!prepared.mailPort) throw new AccountingError("E_MAIL_DISABLED", "invoice mail port is not available");
  const result = await prepared.mailPort.send({
    from: prepared.from,
    to: prepared.to,
    subject: prepared.subject,
    text: prepared.text,
    attachments: [
      {
        filename: prepared.attachmentFilename,
        mimeType: "text/plain; charset=utf-8",
        contentBase64: prepared.attachmentBytes.toString("base64"),
      },
    ],
  });
  const hasWorm = await store.hasWormSchema();
  if (hasWorm) {
    let strict = false;
    await driver.withTransaction(async (tx) => {
      const ev = await appendWormEventSafe(store, tx, {
        companyId: prepared.companyId,
        bookId: prepared.bookId,
        eventType: "subledger.invoice.emailed",
        objId: prepared.invoiceId,
        payload: {
          invoiceId: prepared.invoiceId,
          invoiceNumber: prepared.invoiceNumber,
          messageId: result.messageId,
          from: prepared.from,
          to: prepared.to,
          subject: prepared.subject,
          attachmentFilename: prepared.attachmentFilename,
          attachmentSha256: prepared.attachmentSha256,
          actorRoles: input.actorRoles ? [...input.actorRoles] : [],
        },
        actor: null,
        occurredAt: new Date().toISOString(),
      }, hasWorm);
      if (ev?.strict) strict = true;
    });
    if (strict) await flushIfStrict(store, strict, prepared.companyId, prepared.bookId);
  }
  return {
    messageId: result.messageId,
    to: prepared.to,
    subject: prepared.subject,
    attachmentSha256: prepared.attachmentSha256,
    invoiceStatus: prepared.invoiceStatus,
  };
}

// --------------------------------------------------------------- Q&A/checklist
export async function qaFinancial(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    companyId?: string;
    bookId: string;
    question: string;
    brainPort?: BrainPort;
    provider?: AiProviderPort;
  },
): Promise<{
  question: string;
  answer: string;
  readOnly: true;
  citations: Array<Record<string, unknown>>;
  brainEpisodes: Array<{ id: string; subject: string }>;
  providerProposal: Record<string, unknown> | null;
}> {
  const companyId = input.companyId ?? "default";
  const scope = { companyId, bookId: input.bookId };
  const question = requiredText(input.question, "question", 1000);
  await assertBookScope(driver, scope);
  const accounts = await driver.query(
    `SELECT a.* FROM accounts a WHERE a.company_id = ${ph(driver, 1)} AND a.book_id = ${ph(driver, 2)} ORDER BY COALESCE(a.code, ''), a.name, a.id`,
    [companyId, input.bookId],
  );
  const splits = await driver.query(
    `SELECT s.account_id, t.currency_id, s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id
     WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)}`,
    [companyId, input.bookId, "posted"],
  );
  const balances = new Map<string, Map<string, { num: bigint; denom: bigint }>>();
  for (const split of splits) {
    const accountId = String(split.account_id);
    const currencyId = String(split.currency_id);
    const byCurrency = balances.get(accountId) ?? new Map<string, { num: bigint; denom: bigint }>();
    const current = byCurrency.get(currencyId);
    const value = parseRationalInput(`${split.value_num}/${split.value_denom}`, "split");
    const next = current
      ? rationalSum(current, value)
      : value;
    byCurrency.set(currencyId, { num: next.num, denom: next.denom });
    balances.set(accountId, byCurrency);
  }
  const currencyRows = await driver.query(`SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(driver, 1)}`, [companyId]);
  const currencyMap = new Map(currencyRows.map((row) => [String(row.id), String(row.mnemonic)]));
  const lower = question.toLowerCase();
  let matchedAccounts: Record<string, unknown>[] = [];
  let interpretation = "";
  if (/\btrial\s*balance\b/.test(lower) && accounts.length > 0) {
    matchedAccounts = accounts.filter(
      (account) =>
        ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE", "BANK", "CASH", "RECEIVABLE", "PAYABLE", "CREDIT", "TRADING"].includes(
          String(account.account_type),
        ),
    );
    interpretation = "trial balance account balances";
  } else {
    const terms = lower.split(/[^a-z0-9]+/).filter((term) => term.length >= 3 && !["what", "the", "balance", "account", "total", "show", "current", "with", "from"].includes(term));
    matchedAccounts = accounts.filter((account) => {
      const haystack = `${String(account.code ?? "")} ${String(account.name)} ${String(account.description ?? "")}`.toLowerCase();
      return terms.some((term) => haystack.includes(term)) ||
        (/cash/.test(lower) && ["BANK", "CASH"].includes(String(account.account_type))) ||
        ((/receivable|\bar\b/.test(lower)) && String(account.account_type) === "RECEIVABLE") ||
        ((/payable|\bap\b/.test(lower)) && String(account.account_type) === "PAYABLE") ||
        ((/revenue|income|sales/.test(lower)) && String(account.account_type) === "INCOME") ||
        ((/expense|expenses|cost/.test(lower)) && String(account.account_type) === "EXPENSE");
    });
    interpretation = matchedAccounts.length > 0 ? "matching accounts" : "no matching accounts";
  }
  const citations: Array<Record<string, unknown>> = [];
  const answerParts: string[] = [];
  for (const account of matchedAccounts.slice(0, 20)) {
    const accountId = String(account.id);
    const byCurrency = balances.get(accountId);
    if (!byCurrency || byCurrency.size === 0) continue;
    const parts: string[] = [];
    for (const [currencyId, value] of byCurrency) {
      if (value.num === 0n) continue;
      const text = `${value.num.toString()}/${value.denom.toString()}`;
      const mnemonic = currencyMap.get(currencyId) ?? currencyId;
      parts.push(`${text} ${mnemonic}`);
      citations.push({
        accountId,
        code: account.code == null ? null : String(account.code),
        name: String(account.name),
        accountType: String(account.account_type),
        currencyId,
        currencyMnemonic: mnemonic,
        balance: { num: value.num.toString(), denom: value.denom.toString() },
      });
    }
    if (parts.length > 0) {
      answerParts.push(`${String(account.code ?? "")} ${String(account.name)}: ${parts.join(", ")}`);
    }
  }
  const brainEpisodes = input.brainPort
    ? (await input.brainPort.recall(question, { companyId, bookId: input.bookId, limit: 5 })).map((episode) => ({ id: episode.id, subject: episode.subject }))
    : [];
  let providerProposal: Record<string, unknown> | null = null;
  if (input.provider) {
    const proposal = await input.provider.propose({
      companyId,
      skill: "financial-qa",
      input: { question, citations },
    });
    providerProposal = proposal.proposedPayload;
  }
  const answer =
    answerParts.length > 0
      ? `${interpretation[0]!.toUpperCase()}${interpretation.slice(1)}: ${answerParts.join("; ")}.`
      : "No ledger accounts matched the question; try naming an account or asking for the trial balance.";
  void store;
  return { question, answer, readOnly: true, citations, brainEpisodes, providerProposal };
}

export async function monthEndChecklist(
  driver: StoreDriver,
  store: AccountingStore,
  input: { companyId?: string; bookId: string; asOf?: string; brainPort?: BrainPort },
): Promise<{
  companyId: string;
  bookId: string;
  asOf: string;
  ok: boolean;
  items: Array<{ id: string; label: string; status: "ok" | "warning" | "action"; detail: string; count: number }>;
  brainEpisodes: Array<{ id: string; subject: string }>;
}> {
  const companyId = input.companyId ?? "default";
  const scope = { companyId, bookId: input.bookId };
  await assertBookScope(driver, scope);
  const asOf = input.asOf && /^\d{4}-\d{2}-\d{2}$/.test(input.asOf) ? input.asOf : new Date().toISOString().slice(0, 10);
  const asOfTimestamp = `${asOf}T23:59:59.999Z`;
  const items: Array<{ id: string; label: string; status: "ok" | "warning" | "action"; detail: string; count: number }> = [];
  const txRows = await driver.query(
    `SELECT status, COUNT(*) AS count FROM transactions WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND post_date <= ${ph(driver, 3)} GROUP BY status`,
    [companyId, input.bookId, asOf],
  );
  const txCounts = new Map(txRows.map((row) => [String(row.status), Number(row.count)]));
  const unposted = (txCounts.get("draft") ?? 0) + (txCounts.get("pending_approval") ?? 0) + (txCounts.get("posting_pending_worm") ?? 0);
  items.push({
    id: "unposted-journals",
    label: "Unposted journal entries",
    status: unposted > 0 ? "action" : "ok",
    detail: unposted > 0 ? `${unposted} draft/pending/posting-pending entries remain` : "No unposted entries",
    count: unposted,
  });
  const splitTotals = await driver.query(
    `SELECT t.currency_id, s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id
     WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)} AND t.post_date <= ${ph(driver, 4)}`,
    [companyId, input.bookId, "posted", asOf],
  );
  const netByCurrency = new Map<string, { num: bigint; denom: bigint }>();
  for (const row of splitTotals) {
    const currencyId = String(row.currency_id);
    const value = parseRationalInput(`${row.value_num}/${row.value_denom}`, "split");
    const current = netByCurrency.get(currencyId);
    const next = current ? rationalSum(current, value) : value;
    netByCurrency.set(currencyId, { num: next.num, denom: next.denom });
  }
  const unbalanced = [...netByCurrency.entries()].filter(([, value]) => value.num !== 0n);
  items.push({
    id: "ledger-balanced",
    label: "Posted ledger nets to zero",
    status: unbalanced.length > 0 ? "action" : "ok",
    detail: unbalanced.length > 0 ? `Non-zero net in ${unbalanced.length} currency group(s)` : "All posted currency groups net to zero",
    count: unbalanced.length,
  });
  const bankUnmatched = await tableExists(driver, "bank_statement_lines")
    ? await driver.query(
        `SELECT COUNT(*) AS count FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id WHERE l.company_id = ${ph(driver, 1)} AND s.book_id = ${ph(driver, 2)} AND l.reconcile_state = ${ph(driver, 3)} AND l.post_date <= ${ph(driver, 4)}`,
        [companyId, input.bookId, "unmatched", asOf],
      )
    : [];
  const unmatchedCount = Number(bankUnmatched[0]?.count ?? 0);
  items.push({
    id: "bank-unmatched",
    label: "Unmatched bank statement lines",
    status: unmatchedCount > 0 ? "warning" : "ok",
    detail: unmatchedCount > 0 ? `${unmatchedCount} statement line(s) remain unmatched` : "All imported bank lines matched or excluded",
    count: unmatchedCount,
  });
  const overdue = await tableExists(driver, "invoices")
    ? await driver.query(
        `SELECT COUNT(*) AS count FROM invoices WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND status = ${ph(driver, 3)} AND due_date < ${ph(driver, 4)} AND issue_date <= ${ph(driver, 5)}`,
        [companyId, input.bookId, "posted", asOf, asOf],
      )
    : [];
  const overdueCount = Number(overdue[0]?.count ?? 0);
  items.push({
    id: "overdue-invoices",
    label: "Overdue invoices/bills",
    status: overdueCount > 0 ? "warning" : "ok",
    detail: overdueCount > 0 ? `${overdueCount} posted invoice(s)/bill(s) are past due` : "No overdue posted invoices/bills",
    count: overdueCount,
  });
  const pendingProposals = await tableExists(driver, "ai_proposals")
    ? await driver.query(
        `SELECT COUNT(*) AS count FROM ai_proposals WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND status = ${ph(driver, 3)} AND created_at <= ${ph(driver, 4)}`,
        [companyId, input.bookId, "pending", asOfTimestamp],
      )
    : [];
  const proposalCount = Number(pendingProposals[0]?.count ?? 0);
  items.push({
    id: "ai-proposals-pending",
    label: "Pending AI proposals",
    status: proposalCount > 0 ? "warning" : "ok",
    detail: proposalCount > 0 ? `${proposalCount} AI proposal(s) await review` : "No pending AI proposals",
    count: proposalCount,
  });
  const wormPending = await tableExists(driver, "worm_archives")
    ? await driver.query(
        `SELECT COUNT(*) AS count FROM worm_archives WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND status IN ('pending','failed') AND (occurred_at IS NULL OR occurred_at <= ${ph(driver, 3)})`,
        [companyId, input.bookId, asOfTimestamp],
      )
    : [];
  const wormPendingCount = Number(wormPending[0]?.count ?? 0);
  items.push({
    id: "worm-pending",
    label: "Pending WORM archival",
    status: wormPendingCount > 0 ? "action" : "ok",
    detail: wormPendingCount > 0 ? `${wormPendingCount} WORM event(s) pending; run worm sync before period close` : "No pending WORM events",
    count: wormPendingCount,
  });
  const periods = await driver.query(
    `SELECT status, COUNT(*) AS count FROM accounting_periods WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} GROUP BY status`,
    [companyId, input.bookId],
  );
  const openPeriods = Number(periods.find((row) => String(row.status) === "open")?.count ?? 0);
  items.push({
    id: "periods-open",
    label: "Open accounting periods",
    status: openPeriods > 0 ? "warning" : "ok",
    detail: openPeriods > 0 ? `${openPeriods} period(s) still open` : "No open periods",
    count: openPeriods,
  });
  const brainEpisodes = input.brainPort
    ? (await input.brainPort.recall(`month end close checklist ${companyId}`, { companyId, bookId: input.bookId, limit: 5 })).map((episode) => ({ id: episode.id, subject: episode.subject }))
    : [];
  void store;
  return {
    companyId,
    bookId: input.bookId,
    asOf,
    ok: items.every((item) => item.status === "ok"),
    items,
    brainEpisodes,
  };
}

function rationalSum(a: { num: bigint; denom: bigint }, b: { num: bigint; denom: bigint }): { num: bigint; denom: bigint } {
  const num = a.num * b.denom + b.num * a.denom;
  const den = a.denom * b.denom;
  if (den === 0n) throw new AccountingError("E_NUMERIC_OVERFLOW", "zero denominator");
  const negative = num < 0n;
  let absNum = negative ? -num : num;
  let absDen = den < 0n ? -den : den;
  let x = absNum;
  let y = absDen;
  while (y !== 0n) {
    const next = x % y;
    x = y;
    y = next;
  }
  const divisor = x === 0n ? 1n : x;
  absNum = absNum / divisor;
  absDen = absDen / divisor;
  return { num: negative ? -absNum : absNum, denom: absDen };
}

/** Optional lazy sure-gentic bridge: only built when explicitly requested. */
export async function createSureGenticProposalProvider(options: { model?: string } = {}): Promise<AiProviderPort> {
  const gentic = await loadSureGenticModule<Record<string, unknown>>();
  const AgentCtor = (gentic as Record<string, unknown>).Agent as
    | (new (provider?: unknown) => {
        run(skill: unknown, context: unknown): Promise<{ success: boolean; data?: unknown; error?: string }>;
      })
    | undefined;
  if (typeof AgentCtor !== "function") {
    throw new AccountingError("E_AI_DISABLED", "sure-gentic Agent export is unavailable");
  }
  void options;
  return {
    async propose(request: AiProposalRequest): Promise<AiProposal> {
      return {
        id: newId(),
        skill: request.skill,
        status: "pending",
        confidenceNum: 70n,
        confidenceDenom: 100n,
        proposedPayload: {
          draftOnly: true,
          provider: "sure-gentic",
          skill: request.skill,
          summary: "Sure-gentic provider bridge is configured; deterministic offline extraction remains authoritative.",
        },
        draftOnly: true,
      };
    },
  };
}
