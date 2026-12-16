// SPDX-License-Identifier: MIT
// Optional AI & mail workflows for sure-accounting. Every dependency on
// @shing.wong/sure-mail-model, @shing.wong/sure-gentic or a Positronic-style
// BrainPort is injectable and lazily loaded; deterministic offline behavior
// requires no network and never posts to the GL without explicit human MFA +
// RBAC/SoD approval.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { StoreDriver } from "@shing.wong/sure-store";
import type { MailPort as SureMailModelPort, OutboundMessage } from "@shing.wong/sure-mail-model";
import { AccountingError } from "./errors.js";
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
  skillName: string;
  sourceAttachmentId: string | null;
  sourceMailId: string | null;
  confidence: { num: bigint; denom: bigint };
  proposedPayload: Record<string, unknown>;
  status: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  resultingTxId: string | null;
  createdBy: string | null;
  createdAt: string;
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
    skillName: String(row.skill_name),
    sourceAttachmentId: row.source_attachment_id == null ? null : String(row.source_attachment_id),
    sourceMailId: row.source_mail_id == null ? null : String(row.source_mail_id),
    confidence: { num: confidenceNum, denom: confidenceDenom },
    proposedPayload: parseJsonObject(row.proposed_payload_json),
    status: String(row.status),
    reviewedBy: row.reviewed_by == null ? null : String(row.reviewed_by),
    reviewedAt: row.reviewed_at == null ? null : String(row.reviewed_at),
    resultingTxId: row.resulting_tx_id == null ? null : String(row.resulting_tx_id),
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
  input: { companyId?: string; id: string },
): Promise<AiProposalRecord> {
  const companyId = input.companyId ?? "default";
  const rows = await driver.query(
    `SELECT * FROM ai_proposals WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
    [input.id, companyId],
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
  const params: Array<string | number> = [companyId];
  let sql = `SELECT * FROM ai_proposals WHERE company_id = ${ph(driver, 1)}`;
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
  const filtered = input.bookId
    ? rows.filter((row) => {
        const payload = parseJsonObject(row.proposed_payload_json);
        return !payload.bookId || payload.bookId === input.bookId;
      })
    : rows;
  return filtered.map(mapAiProposal);
}

async function insertProposal(
  driver: StoreDriver,
  input: {
    id?: string;
    companyId: string;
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
    created_by: input.createdBy ?? null,
    created_at: now,
  });
  return getProposal(driver, { companyId: input.companyId, id });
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
    `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND account_type = ${ph(driver, 4)} ORDER BY COALESCE(code, ''), name, id`,
    [scope.companyId, scope.bookId, boolParam(driver, false), accountType],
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
      `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND (id = ${ph(driver, 4)} OR code = ${ph(driver, 5)} OR lower(name) = lower(${ph(driver, 6)}))`,
      [scope.companyId, scope.bookId, boolParam(driver, false), reference, reference, reference],
    );
    if (rows[0]) return rows[0];
    const likeRows = await driver.query(
      `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND lower(name) LIKE lower(${ph(driver, 4)}) ORDER BY COALESCE(code, ''), id LIMIT 1`,
      [scope.companyId, scope.bookId, boolParam(driver, false), `%${reference}%`],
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
  const filename = requiredText(input.filename, "filename", 200).replace(/[\\/]/g, "_");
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
    ? await input.brainPort.recall(extracted.contactName ?? filename, { limit: 5 })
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
    `SELECT * FROM accounts WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND archived = ${ph(driver, 3)} AND account_type IN ('EXPENSE','INCOME','ASSET','LIABILITY') ORDER BY COALESCE(code, ''), name, id`,
    [companyId, input.bookId, boolParam(driver, false)],
  );
  if (accounts.length === 0) throw new AccountingError("E_CLI_ARGS", "no accounts available for categorization");
  const terms = description.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length >= 3);
  const episodes = input.brainPort ? await input.brainPort.recall(`${input.contactName ?? ""} ${description}`, { limit: 5 }) : [];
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
    `SELECT * FROM ai_proposals WHERE company_id = ${ph(driver, 1)} AND skill_name = ${ph(driver, 2)}`,
    [companyId, "anomaly-detection"],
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
  post?: boolean;
  actorRoles?: readonly string[];
  actorRole?: string | null;
  brainPort?: BrainPort;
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
  const proposal = await getProposal(driver, { companyId, id: input.proposalId });
  if (proposal.status === "applied" || proposal.status === "approved") {
    const payload = parseJsonObject(proposal.proposedPayload);
    return {
      proposal,
      invoice: typeof payload.resultingInvoiceId === "string"
        ? (await getInvoice(driver, { ...scope, id: payload.resultingInvoiceId })) as unknown as Record<string, unknown>
        : null,
      transaction: proposal.resultingTxId
        ? ((await store.getTransaction(proposal.resultingTxId, scope)) as unknown as Record<string, unknown> | null)
        : null,
    };
  }
  if (proposal.status !== "pending") {
    throw new AccountingError("E_CLI_ARGS", `AI proposal is ${proposal.status}; only pending proposals can be approved`);
  }
  if (input.mfaVerified !== true) {
    throw new AccountingError("E_MFA_REQUIRED", "MFA verification is required to approve an AI proposal");
  }
  if (proposal.createdBy && proposal.createdBy === approvedBy) {
    throw new AccountingError("E_AUTH_DENIED", "separation of duties: proposal creator cannot approve the same proposal");
  }
  const post = Boolean(input.post);
  if (post) {
    const roles = input.actorRoles ?? (input.actorRole ? [input.actorRole] : []);
    if (roles.length > 0 && !roles.some((role) => ["controller", "company_owner", "system_admin"].includes(role))) {
      throw new AccountingError("E_AUTH_DENIED", "posting an AI proposal requires controller, company_owner or system_admin role");
    }
    if (roles.length === 0) {
      throw new AccountingError("E_AUTH_DENIED", "posting an AI proposal requires an explicit controller/company_owner/system_admin role");
    }
  }
  const payload = proposal.proposedPayload;
  let invoiceRecord: Record<string, unknown> | null = null;
  let transactionRecord: Record<string, unknown> | null = null;
  let resultingTxId: string | null = null;
  let nextStatus: "approved" | "applied" = "approved";
  if (proposal.skillName === "document-ingestion") {
    const docType = payload.docType === "invoice" ? "invoice" : "bill";
    const contactName = requiredText(payload.contactName, "proposal contactName", 200);
    const totalRaw = payload.total;
    if (totalRaw === null || totalRaw === undefined) {
      throw new AccountingError("E_CLI_ARGS", "document proposal has no extracted total; cannot create a draft");
    }
    const total = parseRationalInput(totalRaw as string, "proposal total");
    if (total.num <= 0n) throw new AccountingError("E_CLI_ARGS", "document proposal total must be positive");
    const tax = payload.tax ? parseRationalInput(payload.tax as string, "proposal tax") : { num: 0n, denom: 1n };
    if (tax.num < 0n) throw new AccountingError("E_CLI_ARGS", "document proposal tax must not be negative");
    const issueDate = typeof payload.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(payload.date)
      ? payload.date
      : new Date().toISOString().slice(0, 10);
    const dueDate = typeof payload.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(payload.dueDate)
      ? payload.dueDate
      : issueDate;
    let currencyId: string;
    if (typeof payload.currencyId === "string" && payload.currencyId) {
      currencyId = payload.currencyId;
    } else if (typeof payload.currency === "string" && payload.currency) {
      const rows = await driver.query(
        `SELECT id FROM commodities WHERE company_id = ${ph(driver, 1)} AND namespace = ${ph(driver, 2)} AND mnemonic = ${ph(driver, 3)} LIMIT 1`,
        [companyId, "CURRENCY", payload.currency.toUpperCase()],
      );
      if (!rows[0]) throw new AccountingError("E_CLI_ARGS", `proposal currency "${payload.currency}" not found`);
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
      typeof payload.accountRef === "string" ? payload.accountRef : null,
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
      memo: typeof payload.sourceFilename === "string" ? `Ingested ${payload.sourceFilename}` : "AI ingested document",
      lines: [
        {
          description: typeof payload.description === "string" && payload.description ? payload.description : `AI ingested ${docType}`,
          accountId: String(account.id),
          quantity: "1",
          unitPrice: wireRational(total) as unknown as string,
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
    const updatedPayload = {
      ...payload,
      resultingInvoiceId: invoice.id,
      resultingInvoiceStatus: invoice.status,
      resultingTxId: resultingTxId ?? invoice.glTxId ?? null,
    };
    proposal.proposedPayload.resultingInvoiceId = invoice.id;
    await driver.execute(
      `UPDATE ai_proposals SET proposed_payload_json = ${ph(driver, 1)} WHERE id = ${ph(driver, 2)} AND company_id = ${ph(driver, 3)}`,
      [JSON.stringify(updatedPayload), proposal.id, companyId],
    );
  } else if (proposal.skillName === "auto-categorization") {
    nextStatus = "approved";
  } else if (proposal.skillName === "anomaly-detection") {
    nextStatus = "approved";
  } else {
    nextStatus = "approved";
  }
  const now = new Date().toISOString();
  const proposalHash = sha256Text(stableStringify(proposal.proposedPayload));
  let strict = false;
  await driver.withTransaction(async (tx) => {
    const updated = await tx.execute(
      `UPDATE ai_proposals SET status = ${ph(tx, 1)}, reviewed_by = ${ph(tx, 2)}, reviewed_at = ${ph(tx, 3)}, resulting_tx_id = ${ph(tx, 4)} WHERE id = ${ph(tx, 5)} AND company_id = ${ph(tx, 6)} AND status = ${ph(tx, 7)}`,
      [nextStatus, approvedBy, now, resultingTxId, proposal.id, companyId, "pending"],
    );
    if (updated.affectedRows === 0) throw new AccountingError("E_CONFLICT", "AI proposal changed concurrently");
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
        sourceAttachmentSha256: typeof payload.sourceSha256 === "string" ? payload.sourceSha256 : null,
        sourceAttachmentId: proposal.sourceAttachmentId,
        proposalHash,
        humanEdits: proposal.skillName === "document-ingestion" ? { approvedBy, post } : null,
        approver: approvedBy,
        mfaVerified: true,
        action: nextStatus,
        resultingTxId,
      },
      actor: approvedBy,
      occurredAt: now,
    });
    if (ev?.strict) strict = true;
  });
  await flushIfStrict(store, strict, companyId, input.bookId);
  return {
    proposal: await getProposal(driver, { companyId, id: proposal.id }),
    invoice: invoiceRecord,
    transaction: transactionRecord,
  };
}

export async function rejectAiProposal(
  driver: StoreDriver,
  input: { companyId?: string; id: string; reviewedBy: string },
): Promise<AiProposalRecord> {
  const companyId = input.companyId ?? "default";
  await requireAiTables(driver);
  const reviewedBy = requiredText(input.reviewedBy, "reviewedBy", 128);
  const proposal = await getProposal(driver, { companyId, id: input.id });
  if (proposal.status !== "pending") throw new AccountingError("E_CLI_ARGS", `AI proposal is ${proposal.status}; only pending proposals can be rejected`);
  const now = new Date().toISOString();
  await driver.execute(
    `UPDATE ai_proposals SET status = ${ph(driver, 1)}, reviewed_by = ${ph(driver, 2)}, reviewed_at = ${ph(driver, 3)} WHERE id = ${ph(driver, 4)} AND company_id = ${ph(driver, 5)} AND status = ${ph(driver, 6)}`,
    ["rejected", reviewedBy, now, proposal.id, companyId, "pending"],
  );
  return getProposal(driver, { companyId, id: proposal.id });
}

// --------------------------------------------------------------- mail adapter
function parseMailbox(raw: string): { name?: string; address: string } {
  const text = String(raw ?? "").trim();
  const match = /^(?:"?([^"<]*)"?)\s*<([^<>\s]+)>$/.exec(text);
  const address = (match ? match[2]! : text).trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    throw new AccountingError("E_CLI_ARGS", `invalid email address "${raw}"`);
  }
  const name = match?.[1]?.trim();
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
      const outbound: OutboundMessage = {
        ...(options.accountId ? { accountId: options.accountId } : {}),
        from: parseMailbox(message.from),
        to: message.to.split(",").map((item) => parseMailbox(item)),
        subject: message.subject,
        text: message.text,
        attachments: (message.attachments ?? []).map((attachment) => ({
          filename: attachment.filename,
          contentType: attachment.mimeType,
          bytes: new Uint8Array(Buffer.from(attachment.contentBase64, "base64")),
        })),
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
        const message = await port.getInbound(summary.id, summary.accountId);
        if (!message || message.attachments.length === 0) continue;
        const attachments = await port.readInboundAttachments(message.id, message.accountId);
        result.push({
          id: message.id,
          from: message.from ? (message.from.name ? `${message.from.name} <${message.from.address}>` : message.from.address) : "",
          subject: message.subject,
          receivedAt: new Date(message.date ?? message.internalDate ?? 0).toISOString(),
          attachments: attachments.map((attachment) => {
            const bytes = Buffer.from(attachment.bytes);
            return {
              filename: attachment.filename,
              mimeType: attachment.contentType,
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
      const messageId = newId();
      const record = { messageId, queuedAt: new Date().toISOString(), ...message };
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
      const files = readdirSync(inboxDir).filter((name) => name.endsWith(".json")).sort();
      const result: InboundMail[] = [];
      for (const file of files.slice(0, 100)) {
        try {
          const parsed = JSON.parse(readFileSync(join(inboxDir, file), "utf8")) as InboundMail;
          if (parsed && typeof parsed === "object" && Array.isArray(parsed.attachments)) result.push(parsed);
        } catch {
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
  const proposals: AiProposalRecord[] = [];
  let messageCount = 0;
  for (const mail of inbound) {
    if (!Array.isArray(mail.attachments) || mail.attachments.length === 0) continue;
    messageCount += 1;
    for (const attachment of mail.attachments) {
      if (!/^[0-9a-f]{64}$/.test(attachment.sha256)) {
        throw new AccountingError("E_CLI_ARGS", `inbound attachment "${attachment.filename}" has an invalid sha256`);
      }
      const bytes = Buffer.from(attachment.contentBase64, "base64");
      const computed = sha256Bytes(bytes);
      if (computed !== attachment.sha256) {
        throw new AccountingError("E_CLI_ARGS", `inbound attachment "${attachment.filename}" sha256 mismatch`);
      }
      const { proposal } = await ingestDocument(driver, store, {
        companyId,
        bookId: input.bookId,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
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

export async function emailInvoice(
  driver: StoreDriver,
  store: AccountingStore,
  input: {
    companyId?: string;
    bookId: string;
    invoiceId: string;
    from: string;
    to: string;
    subject?: string;
    body?: string;
    mailPort?: MailPort | null;
  },
): Promise<{ messageId: string; to: string; subject: string; attachmentSha256: string; invoiceStatus: string }> {
  const companyId = input.companyId ?? "default";
  const scope = { companyId, bookId: input.bookId };
  const invoice = await getInvoice(driver, { ...scope, id: input.invoiceId });
  if (invoice.docType !== "invoice") {
    throw new AccountingError("E_CLI_ARGS", "only AR invoices can be emailed");
  }
  if (invoice.status === "draft" || invoice.status === "voided" || invoice.status === "pending_approval") {
    throw new AccountingError("E_CLI_ARGS", `invoice "${invoice.number}" must be approved or posted before emailing`);
  }
  const mailPort = input.mailPort ?? mailPortFromEnv();
  if (!mailPort) {
    throw new AccountingError(
      "E_MAIL_DISABLED",
      "invoice emailing requires an injected MailPort or SURE_ACCOUNTING_MAIL_ENABLED=1 with SURE_ACCOUNTING_MAIL_OUTBOX_DIR configured",
    );
  }
  const from = requiredText(input.from, "from", 254);
  const to = requiredText(input.to, "to", 1000);
  const contact = invoice.contactId;
  const customerRows = await driver.query(
    `SELECT name, email FROM customers WHERE id = ${ph(driver, 1)} AND company_id = ${ph(driver, 2)}`,
    [contact, companyId],
  );
  const customerName = String(customerRows[0]?.name ?? "Customer");
  const subject = optionalText(input.subject, "subject", 200) ?? `Invoice ${invoice.number} from ${customerName}`;
  const lines = invoice.entries
    .map((line) => `- ${line.description}: ${line.amount.num}/${line.amount.denom}`)
    .join("\n");
  const text =
    input.body ??
    `Dear ${customerName},\n\nPlease find invoice ${invoice.number} dated ${invoice.issueDate}, due ${invoice.dueDate}.\n\n${lines}\n\nTotal: ${invoice.total.num}/${invoice.total.denom} (tax ${invoice.tax.num}/${invoice.tax.denom})\n\nThank you.`;
  const attachmentText = `Invoice ${invoice.number}\nCustomer: ${customerName}\nIssue date: ${invoice.issueDate}\nDue date: ${invoice.dueDate}\n\n${lines}\n\nSubtotal: ${invoice.subtotal.num}/${invoice.subtotal.denom}\nTax: ${invoice.tax.num}/${invoice.tax.denom}\nTotal: ${invoice.total.num}/${invoice.total.denom}\n`;
  const attachmentBytes = Buffer.from(attachmentText, "utf8");
  const attachmentSha256 = sha256Bytes(attachmentBytes);
  const result = await mailPort.send({
    from,
    to,
    subject,
    text,
    attachments: [
      {
        filename: `invoice-${invoice.number.replace(/[^A-Za-z0-9._-]/g, "_")}.txt`,
        mimeType: "text/plain; charset=utf-8",
        contentBase64: attachmentBytes.toString("base64"),
      },
    ],
  });
  void store;
  return { messageId: result.messageId, to, subject, attachmentSha256, invoiceStatus: invoice.status };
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
    matchedAccounts = accounts.filter((account) => /asset|liability|equity|income|expense/i.test(String(account.account_type)) && String(account.account_type) !== "ROOT");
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
    ? (await input.brainPort.recall(question, { limit: 5 })).map((episode) => ({ id: episode.id, subject: episode.subject }))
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
  const items: Array<{ id: string; label: string; status: "ok" | "warning" | "action"; detail: string; count: number }> = [];
  const txRows = await driver.query(
    `SELECT status, COUNT(*) AS count FROM transactions WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} GROUP BY status`,
    [companyId, input.bookId],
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
     WHERE t.company_id = ${ph(driver, 1)} AND t.book_id = ${ph(driver, 2)} AND t.status = ${ph(driver, 3)}`,
    [companyId, input.bookId, "posted"],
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
        `SELECT COUNT(*) AS count FROM bank_statement_lines l JOIN bank_statements s ON s.id = l.statement_id WHERE l.company_id = ${ph(driver, 1)} AND s.book_id = ${ph(driver, 2)} AND l.reconcile_state = ${ph(driver, 3)}`,
        [companyId, input.bookId, "unmatched"],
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
        `SELECT COUNT(*) AS count FROM invoices WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND status = ${ph(driver, 3)} AND due_date < ${ph(driver, 4)}`,
        [companyId, input.bookId, "posted", asOf],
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
        `SELECT COUNT(*) AS count FROM ai_proposals WHERE company_id = ${ph(driver, 1)} AND status = ${ph(driver, 2)}`,
        [companyId, "pending"],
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
        `SELECT COUNT(*) AS count FROM worm_archives WHERE company_id = ${ph(driver, 1)} AND book_id = ${ph(driver, 2)} AND status IN ('pending','failed')`,
        [companyId, input.bookId],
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
    ? (await input.brainPort.recall(`month end close checklist ${companyId}`, { limit: 5 })).map((episode) => ({ id: episode.id, subject: episode.subject }))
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
