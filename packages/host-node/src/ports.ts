// SPDX-License-Identifier: MIT
// Pluggable host ports and deterministic offline fakes. Core accounting never
// depends on any of these; opt-in adapters (sure-worm, sure-mail, sure-gentic,
// Positronic) are loaded lazily through importOptionalModule().

import { createHash, randomUUID } from "node:crypto";
import { AccountingError } from "./errors.js";

export interface WormEvent {
  companyId: string;
  bookId: string;
  eventType: string;
  objId?: string | null;
  payload: unknown;
  occurredAt?: string;
}

export interface WormSignature {
  alg: "ed25519" | "ml-dsa-65";
  keyId: string;
  sig: string;
}

export interface WormReceipt {
  id: string;
  companyId: string;
  bookId: string;
  seqNo: bigint;
  eventType: string;
  objId: string | null;
  payloadSha256: string;
  prevEntryHash: string | null;
  entryHash: string;
  signatures: WormSignature[];
  retainedUntil: string;
  status: "archived" | "pending" | "verified" | "failed";
}

export interface WormArchivePort {
  append(event: WormEvent): Promise<WormReceipt>;
  head(bookId: string): Promise<{ seqNo: bigint; entryHash: string } | null>;
  verify(bookId: string): Promise<{ ok: boolean; entries: number; errors: string[] }>;
}

export interface OutboundMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  attachments?: Array<{ filename: string; mimeType: string; contentBase64: string }>;
}

export interface InboundAttachment {
  filename: string;
  mimeType: string;
  contentBase64: string;
  sha256: string;
}

export interface InboundMail {
  id: string;
  from: string;
  subject: string;
  receivedAt: string;
  attachments: InboundAttachment[];
}

export interface MailPort {
  send(message: OutboundMail): Promise<{ messageId: string }>;
  ingest(): Promise<InboundMail[]>;
}

export interface BrainEpisode {
  id: string;
  subject: string;
  summary: string;
  tags?: string[];
  companyId?: string;
  bookId?: string;
}

export interface BrainRecallScope {
  companyId: string;
  bookId?: string;
}

export interface BrainPort {
  recall(query: string, options: BrainRecallScope & { limit?: number }): Promise<BrainEpisode[]>;
  ask(entity: string, options: BrainRecallScope): Promise<Record<string, unknown> | null>;
}

export interface AiProposalRequest {
  companyId: string;
  skill: string;
  sourceAttachmentId?: string | null;
  sourceMailId?: string | null;
  input: unknown;
}

export interface AiProposal {
  id: string;
  skill: string;
  status: "pending" | "approved" | "rejected" | "applied";
  confidenceNum: bigint;
  confidenceDenom: bigint;
  proposedPayload: Record<string, unknown>;
  draftOnly: true;
}

export interface AiProviderPort {
  propose(request: AiProposalRequest): Promise<AiProposal>;
}

function sha256Hex(input: unknown): string {
  if (input instanceof Uint8Array) return createHash("sha256").update(Buffer.from(input)).digest("hex");
  const text = typeof input === "string" ? input : JSON.stringify(input);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Deterministic in-memory WORM chain fake for offline tests and dry runs. */
export function createFakeWormPort(options: { keyId?: string; retainedUntil?: string; now?: () => Date } = {}): WormArchivePort & {
  entries(bookId: string): WormReceipt[];
} {
  const keyId = options.keyId ?? "fake-k1";
  const retainedUntil = options.retainedUntil ?? "9999-12-31T00:00:00.000Z";
  const now = options.now ?? (() => new Date());
  const chains = new Map<string, WormReceipt[]>();

  return {
    entries(bookId) {
      return [...(chains.get(bookId) ?? [])];
    },
    async append(event) {
      const chain = chains.get(event.bookId) ?? [];
      const previous = chain[chain.length - 1];
      const payloadSha256 = sha256Hex(event.payload);
      const prevEntryHash = previous ? previous.entryHash : null;
      const entryHash = sha256Hex(`${prevEntryHash ?? "genesis"}|${payloadSha256}`);
      const body = Object.freeze({ ...event, occurredAt: event.occurredAt ?? now().toISOString() });
      const sig = createHash("sha256").update(`${body.occurredAt}|${entryHash}`).digest("hex");
      const receipt: WormReceipt = {
        id: randomUUID(),
        companyId: event.companyId,
        bookId: event.bookId,
        seqNo: BigInt(chain.length + 1),
        eventType: event.eventType,
        objId: event.objId ?? null,
        payloadSha256,
        prevEntryHash,
        entryHash,
        signatures: [
          { alg: "ed25519", keyId: `${keyId}-ed25519`, sig: `fake:${sig}` },
          { alg: "ml-dsa-65", keyId: `${keyId}-mldsa65`, sig: `fake:${sig}` },
        ],
        retainedUntil,
        status: "archived",
      };
      chain.push(receipt);
      chains.set(event.bookId, chain);
      return receipt;
    },
    async head(bookId) {
      const chain = chains.get(bookId) ?? [];
      const last = chain[chain.length - 1];
      return last ? { seqNo: last.seqNo, entryHash: last.entryHash } : null;
    },
    async verify(bookId) {
      const chain = chains.get(bookId) ?? [];
      const errors: string[] = [];
      let prev: string | null = null;
      for (let index = 0; index < chain.length; index += 1) {
        const entry = chain[index]!;
        if (entry.seqNo !== BigInt(index + 1)) errors.push(`seqNo mismatch at ${index}`);
        if (entry.prevEntryHash !== prev) errors.push(`prevEntryHash mismatch at ${index}`);
        const expected = sha256Hex(`${prev ?? "genesis"}|${entry.payloadSha256}`);
        if (entry.entryHash !== expected) errors.push(`entryHash mismatch at ${index}`);
        prev = entry.entryHash;
      }
      return { ok: errors.length === 0, entries: chain.length, errors };
    },
  };
}

/** Deterministic in-memory mail fake. */
export function createFakeMailPort(seed: { inbound?: InboundMail[] } = {}): MailPort & {
  sent: OutboundMail[];
  queueInbound(message: Omit<InboundMail, "id" | "receivedAt" | "attachments"> & { attachments?: Array<{ filename: string; mimeType: string; contentBase64: string }> }): InboundMail;
} {
  const sent: OutboundMail[] = [];
  const inbound: InboundMail[] = [...(seed.inbound ?? [])];
  return {
    sent,
    queueInbound(message) {
      const entry: InboundMail = {
        id: randomUUID(),
        from: message.from,
        subject: message.subject,
        receivedAt: new Date(0).toISOString(),
        attachments: (message.attachments ?? []).map((attachment) => ({
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          contentBase64: attachment.contentBase64,
          sha256: sha256Hex(Buffer.from(attachment.contentBase64, "base64")),
        })),
      };
      inbound.push(entry);
      return entry;
    },
    async send(message) {
      sent.push(message);
      return { messageId: randomUUID() };
    },
    async ingest() {
      return [...inbound];
    },
  };
}

/** Deterministic offline brain fake (same contract shape as Positronic recall/ask). */
export function createFakeBrainPort(seed: { episodes?: BrainEpisode[]; dossiers?: Record<string, Record<string, unknown>> } = {}): BrainPort {
  const episodes = seed.episodes ?? [];
  const dossiers = seed.dossiers ?? {};
  function assertScope(options: BrainRecallScope): BrainRecallScope {
    if (!options || typeof options.companyId !== "string" || options.companyId.trim() === "") {
      throw new AccountingError("E_CLI_ARGS", "BrainPort requires a { companyId, bookId? } tenant scope");
    }
    return options;
  }
  return {
    async recall(query, options) {
      const scope = assertScope(options);
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const limit = options.limit ?? 10;
      return episodes
        .filter((episode) => episode.companyId === scope.companyId)
        .filter((episode) => scope.bookId === undefined || episode.bookId === undefined || episode.bookId === scope.bookId)
        .filter((episode) => {
          const haystack = `${episode.subject} ${episode.summary} ${(episode.tags ?? []).join(" ")}`.toLowerCase();
          return terms.length === 0 || terms.some((term) => haystack.includes(term));
        })
        .slice(0, limit);
    },
    async ask(entity, options) {
      const scope = assertScope(options);
      const dossier = dossiers[entity];
      if (!dossier) return null;
      if (typeof dossier.companyId === "string" && dossier.companyId !== scope.companyId) return null;
      if (typeof dossier.companyId !== "string") return null;
      if (scope.bookId !== undefined && typeof dossier.bookId === "string" && dossier.bookId !== scope.bookId) return null;
      return dossier;
    },
  };
}

/** Deterministic draft-only AI provider fake. Never posts to the ledger. */
export function createFakeAiPort(): AiProviderPort {
  return {
    async propose(request) {
      return {
        id: randomUUID(),
        skill: request.skill,
        status: "pending",
        confidenceNum: 1n,
        confidenceDenom: 1n,
        proposedPayload: {
          draftOnly: true,
          sourceAttachmentId: request.sourceAttachmentId ?? null,
          sourceMailId: request.sourceMailId ?? null,
        },
        draftOnly: true,
      };
    },
  };
}

/** Lazy optional-module loader. Never called during default Core GL boot. */
export async function importOptionalModule<T = Record<string, unknown>>(
  specifier: string,
  missingCode: "E_WORM_VERIFY_FAILED" | "E_MAIL_DISABLED" | "E_AI_DISABLED" = "E_AI_DISABLED",
): Promise<T> {
  try {
    return (await import(specifier)) as T;
  } catch (error) {
    throw new AccountingError(
      missingCode,
      `optional module "${specifier}" is not enabled or not installed`,
      { module: specifier },
      { cause: error },
    );
  }
}

export async function loadSureWormModule<T = Record<string, unknown>>(): Promise<T> {
  return importOptionalModule<T>("@shing.wong/sure-worm", "E_WORM_VERIFY_FAILED");
}
export async function loadSureMailModule<T = Record<string, unknown>>(): Promise<T> {
  return importOptionalModule<T>("@shing.wong/sure-mail", "E_MAIL_DISABLED");
}
export async function loadSureGenticModule<T = Record<string, unknown>>(): Promise<T> {
  return importOptionalModule<T>("@shing.wong/sure-gentic", "E_AI_DISABLED");
}
export async function loadSureMailModelModule<T = Record<string, unknown>>(): Promise<T> {
  return importOptionalModule<T>("@shing.wong/sure-mail-model", "E_MAIL_DISABLED");
}
