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
    requiredCapabilities: ["ledger.read", "audit.append"],
    optionalCapabilities: ["documents.render"],
  },
  id: "dummy",
  packageName: "@example/dummy-vertical",
  version: "1.2.3",
  commitSha: "deadbeef",
  sourceUrl: "https://example.invalid/dummy-vertical",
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
  routes: { apiPrefix: "/api/v/dummy" },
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

export default dummyManifestV2;
export const manifest = dummyManifestV2;
