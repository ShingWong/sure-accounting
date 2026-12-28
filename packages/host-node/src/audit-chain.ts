// SPDX-License-Identifier: MIT
// Transactional append-only audit hash-chain helper shared by P0b modules.

import { createHash } from "node:crypto";
import type { StoreExecutor } from "@shing.wong/sure-store";
import { placeholderFor } from "./driver.js";
import { newId } from "./schema.js";

export interface AuditEventInput {
  readonly companyId: string;
  readonly actorUserId?: string | null;
  readonly actorRole?: string | null;
  readonly eventType: string;
  readonly objType?: string | null;
  readonly objId?: string | null;
  readonly summary: Record<string, unknown>;
  readonly occurredAt?: string;
}

export async function appendAuditEventInTransaction(
  executor: StoreExecutor,
  input: AuditEventInput,
): Promise<{ readonly id: string; readonly auditHash: string }> {
  const p = (index: number) => placeholderFor(executor as never, index);
  const timestamp = input.occurredAt ?? new Date().toISOString();
  const prevRows = await executor.query(
    `SELECT audit_hash FROM audit_events WHERE company_id = ${p(1)} ORDER BY created_at DESC, id DESC LIMIT 1`,
    [input.companyId],
  );
  const prev = prevRows[0]?.audit_hash ? String(prevRows[0].audit_hash) : "";
  const id = newId();
  const hash = createHash("sha256")
    .update(
      `${prev}|${input.companyId}|${input.eventType}|${input.objType ?? ""}|${input.objId ?? ""}|${JSON.stringify(input.summary)}|${timestamp}`,
      "utf8",
    )
    .digest("hex");
  const values = [
    id,
    input.companyId,
    input.actorUserId ?? null,
    input.actorRole ?? "system",
    input.eventType,
    input.objType ?? null,
    input.objId ?? null,
    JSON.stringify(input.summary),
    prev || null,
    hash,
    timestamp,
  ];
  const marks = values.map((_, index) => p(index + 1)).join(", ");
  await executor.execute(
    `INSERT INTO audit_events (id, company_id, actor_user_id, actor_role, event_type, obj_type, obj_id, summary_json, prev_audit_hash, audit_hash, created_at) VALUES (${marks})`,
    values as never[],
  );
  return { id, auditHash: hash };
}
