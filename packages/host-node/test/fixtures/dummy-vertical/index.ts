// SPDX-License-Identifier: MIT
// Generic in-test dummy vertical fixture (ZERO premium-finance logic). It is
// deliberately outside package.json/package-lock.json and only referenced by
// the Flag-ON trusted build-root generator in tests/gates.

import type { ColumnSpec, TableSpec } from "@shing.wong/sure-accounting-model";
import type { SureVerticalManifest } from "@shing.wong/sure-accounting-model/plugin";

const dummyTableV1: TableSpec = {
  name: "dummy_widgets",
  module: "dummy" as never,
  description: "Dummy vertical widgets for P0a kernel tests.",
  columns: [
    { name: "id", type: "text", primaryKey: true },
    { name: "company_id", type: "text" },
    { name: "branch_id", type: "text" },
    { name: "label", type: "text" },
    { name: "version", type: "integer", default: 1 },
  ],
  indexes: [
    { columns: ["company_id", "branch_id"] },
  ],
};

const notesColumn: ColumnSpec = { name: "notes", type: "text", nullable: true };

const dummyTableV2: TableSpec = {
  ...dummyTableV1,
  columns: [...dummyTableV1.columns, notesColumn],
};

export const dummyManifestV1: SureVerticalManifest = {
  compatibility: {
    manifestVersion: 1,
    minHostApiVersion: "1.0.0",
    maxHostApiVersion: "1.9.9",
    requiredCapabilities: ["ledger.post", "ledger.read", "audit.append"],
    optionalCapabilities: ["inventory.port"],
  },
  id: "dummy",
  packageName: "@example/dummy-vertical",
  version: "1.2.3",
  commitSha: "deadbeef",
  sourceUrl: "https://example.invalid/dummy-vertical",
  uiEntry: "./ui.ts",
  license: "AGPL-3.0-or-later OR LicenseRef-Commercial",
  schemaVersion: 1,
  displayName: "Dummy Vertical",
  tablePrefix: "dummy_",
  requiredCoreModules: ["auth", "subledgers"],
  tables: [dummyTableV1],
  rbac: {
    actions: ["dummy:widget:read", "dummy:widget:write", "dummy:report:read"],
    roles: [
      {
        id: "dummy_admin",
        audience: "internal",
        actions: ["dummy:widget:read", "dummy:widget:write", "dummy:report:read"],
        unscopedInternal: true,
        sodPairs: [],
        mfaStepUpActions: [],
      },
      {
        id: "dummy_portal",
        audience: "portal",
        actions: ["dummy:widget:read", "dummy:report:read"],
        unscopedInternal: false,
        sodPairs: [],
        mfaStepUpActions: [],
      },
    ],
    userScopeFields: [{ key: "branch_id", label: "Branch", required: true }],
  },
  routes: {
    apiPrefix: "/api/v/dummy",
    publicPrefix: "/public/dummy",
    publicRoutes: [
      {
        method: "POST",
        path: "/ping",
        maxBodyBytes: 1024,
        contentTypes: ["application/json"],
        rateLimit: { max: 3, windowMs: 60_000 },
        antiSpam: true,
      },
    ],
  },
  reports: [
    {
      type: "dummy-report",
      title: "Dummy Report",
      description: "Generic dummy vertical report.",
      formats: ["json", "html", "csv"],
      portalAllowed: true,
    },
  ],
  coaTemplates: [],
  demoContributor: { id: "dummy-demo", reservedCompanyIds: ["example-dummy"] },
  createRoutes: (ports: any) => createDummyRoutes(ports),
  createPublicRoutes: (ports: any) => createDummyPublicRoutes(ports),
  checkDisableBlockers: async (driver: unknown, scope: { companyId: string; bookId: string }) => {
    const db = driver as { query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>; engineName?: string };
    const result = await db.query("SELECT company_id FROM dummy_widgets");
    const blockers = result.filter((row) => String(row.company_id) === scope.companyId);
    return blockers.length > 0 ? "dummy widgets exist" : null;
  },
};

const dummyManifestV2: SureVerticalManifest = {
  ...dummyManifestV1,
  schemaVersion: 2,
  tables: [dummyTableV2],
  migrations: [
    {
      version: 2,
      description: "Add nullable notes column to dummy_widgets",
      addColumns: [{ table: "dummy_widgets", column: notesColumn }],
    },
  ],
};

function placeholder(tx: any, index: number): string {
  return tx?.bindingName === "pg" ? `$${index}` : "?";
}

function createDummyPublicRoutes(_ports: any): Record<string, (req: any) => Promise<any>> {
  return {
    "POST /ping": async (req: any) => {
      await req.audit?.({
        eventType: "dummy.public.ping",
        objType: "public_route",
        objId: "/public/dummy/ping",
        summary: { ...(req.body ?? {}), path: req.path },
      });
      return { status: 200, data: { pong: true } };
    },
  };
}

function createDummyRoutes(ports: any): Record<string, (req: any) => Promise<any>> {
  async function authorize(req: any, action: string, resourceScope: Record<string, unknown>) {
    if (ports && typeof ports.authorize === "function") {
      await ports.authorize(req, { action, resourceScope });
    }
  }

  const postWidgets = async (req: any) => {
      const body = req.body ?? {};
      const branchId = String(body.branch_id ?? body.branchId ?? "B1").trim() || "B1";
      await authorize(req, "dummy:widget:write", { branch_id: branchId });
      const tx = req.tx ?? req.executionContext?.tx;
      if (!tx) throw new Error("dummy route requires transaction-scoped execution context");
      const id = String(body.id ?? "").trim() || `dw_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
      const label = String(body.label ?? body.name ?? "Dummy widget").trim() || "Dummy widget";
      const notes = body.notes === undefined || body.notes === null ? null : String(body.notes);
      const ph = (index: number) => placeholder(tx, index);
      await tx.execute(
        `INSERT INTO dummy_widgets (id, company_id, branch_id, label, notes, version) VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)})`,
        [id, req.companyId, branchId, label, notes, 1],
      );

      const useOutbox = typeof ports?.enqueueOutboxJournal === "function";
      let debitCode = String(body.debitAccountCode ?? body.debitAccount ?? "").trim();
      let creditCode = String(body.creditAccountCode ?? body.creditAccount ?? "").trim();
      if (!debitCode || !creditCode) {
        if (useOutbox) {
          if (!debitCode) debitCode = "1000";
          if (!creditCode) creditCode = "4000";
        } else {
          const rows = await tx.query(
            `SELECT code FROM accounts WHERE company_id = ${ph(1)} AND book_id = ${ph(2)} AND code IS NOT NULL ORDER BY code`,
            [req.companyId, req.bookId],
          );
          const codes = rows.map((row: any) => String(row.code)).filter(Boolean);
          if (!debitCode) debitCode = codes[0] ?? "";
          if (!creditCode) creditCode = codes.find((code: string) => code !== debitCode) ?? "";
        }
      }
      if (!debitCode || !creditCode) {
        throw new Error("dummy route requires two account codes for the GL posting");
      }
      const sourceEventId = String(body.sourceEventId ?? body.source_event_id ?? `dummy-widget:${id}`).trim();
      const idempotencyKey = String(body.idempotencyKey ?? body.idempotency_key ?? `dummy-widget:${sourceEventId}`).trim();
      const entryDate = String(body.entryDate ?? body.postDate ?? body.date ?? new Date().toISOString().slice(0, 10)).trim();
      const currency = String(body.currency ?? "USD").trim().toUpperCase();
      const amount = body.amount ?? "1";
      const description = String(body.description ?? label);
      const ctx = req.executionContext ?? { tx, companyId: req.companyId, bookId: req.bookId, actorId: req.actorId ?? null, now: new Date(), operationId: "dummy-route" };
      const journalInput = {
        companyId: req.companyId,
        bookId: req.bookId,
        verticalId: "dummy",
        sourceEventId,
        idempotencyKey,
        entryDate,
        currency,
        description,
        splits: [
          { accountCode: debitCode, direction: "debit", amount, memo: label },
          { accountCode: creditCode, direction: "credit", amount, memo: label },
        ],
      };
      let receipt: any;
      if (useOutbox) {
        const helper = ports.enqueueOutboxJournal;
        receipt = typeof helper === "function" ? await helper(ctx, journalInput) : await helper.enqueue(ctx, journalInput);
      } else {
        receipt = await ports.ledgerPost.postJournalInTransaction(ctx, journalInput);
      }
      if (
        body.faultAfterPost === true ||
        body.simulateFaultAfterPost === true ||
        body.fault === "after-post" ||
        req.query?.fault === "after-post"
      ) {
        throw new Error("injected dummy Mode A fault after GL post");
      }
      return {
        status: 201,
        data: {
          widget: { id, companyId: req.companyId, branchId, label, notes, version: 1 },
          receipt,
        },
      };
    };
  const getWidgets = async (req: any) => {
      const branchId = String(req.query?.branch_id ?? req.query?.branchId ?? "").trim();
      await authorize(req, "dummy:widget:read", branchId ? { branch_id: branchId } : {});
      const tx = req.tx ?? req.executionContext?.tx;
      if (!tx) throw new Error("dummy route requires transaction-scoped execution context");
      const ph = (index: number) => placeholder(tx, index);
      const rows = branchId
        ? await tx.query(
            `SELECT id, company_id, branch_id, label, notes, version FROM dummy_widgets WHERE company_id = ${ph(1)} AND branch_id = ${ph(2)} ORDER BY id`,
            [req.companyId, branchId],
          )
        : await tx.query(
            `SELECT id, company_id, branch_id, label, notes, version FROM dummy_widgets WHERE company_id = ${ph(1)} ORDER BY id`,
            [req.companyId],
          );
      return {
        status: 200,
        data: {
          widgets: rows.map((row: any) => ({
            id: String(row.id),
            companyId: String(row.company_id),
            branchId: String(row.branch_id),
            label: String(row.label),
            notes: row.notes == null ? null : String(row.notes),
            version: Number(row.version ?? 1),
          })),
        },
      };
    };
  return {
    "POST /widgets": Object.assign(postWidgets, {
      ssoMode: "strict",
      requireMfa: true,
      action: "dummy:widget:write",
    }),
    "GET /widgets": Object.assign(getWidgets, {
      ssoMode: "standard",
      action: "dummy:widget:read",
    }),
  };
}

export default dummyManifestV2;
export const manifest = dummyManifestV2;
