// SPDX-License-Identifier: MIT
// Stage P0a vertical plugin kernel tests: manifest validation, trusted build
// roots, multi-role authorization/revocation/F2 scoping, cross-engine schema
// migrations/failure injection, vertical migration runner, WORM snapshots and
// (Flag-ON dummy fixture) license/portal HTTP + CLI surface.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import {
  AccountingError,
  applySchema,
  applyVerticalMigrations,
  canonicalVerticalSchemaChecksum,
  createAccountingAuth,
  initCoreBook,
  licenseCliNotice,
  licensePayload,
  loadVerticalRegistry,
  openDriver,
  renderLicenseHtml,
} from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";
import { REGISTERED_VERTICAL_IDS } from "../dist/generated/vertical-registry.js";
import {
  assertHostCompatibility,
  assertNoVerticalCollisions,
  validateVerticalManifest,
} from "@shing.wong/sure-accounting-model/plugin";
import { withEngine } from "./engine-helpers.mjs";
import { main as cliMain } from "../../cli/dist/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const UI_DIR = resolve(REPO_ROOT, "ui", "dist");
const HAS_DUMMY = REGISTERED_VERTICAL_IDS.includes("dummy");
if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

function tempDir(t, prefix = "sure-accounting-p0a-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (t) t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeManifest(overrides = {}) {
  const v = overrides.id ?? "testv";
  const prefix = overrides.tablePrefix ?? `${v}_`;
  const tableBase = {
    name: `${prefix}items`,
    module: v,
    description: "Test vertical items.",
    columns: [
      { name: "id", type: "text", primaryKey: true },
      { name: "company_id", type: "text" },
      { name: "label", type: "text" },
    ],
    indexes: [{ columns: ["company_id"] }],
  };
  const tableV2 = {
    ...tableBase,
    columns: [...tableBase.columns, { name: "notes", type: "text", nullable: true }],
  };
  return {
    compatibility: {
      manifestVersion: 1,
      minHostApiVersion: "1.0.0",
      maxHostApiVersion: "1.9.9",
      requiredCapabilities: ["ledger.read", "audit.append"],
      optionalCapabilities: ["documents.render"],
    },
    id: v,
    packageName: `@example/${v}`,
    version: "1.0.0",
    commitSha: "abcdef1",
    sourceUrl: `https://example.invalid/${v}`,
    license: "MIT",
    schemaVersion: 2,
    displayName: `${v} vertical`,
    tablePrefix: prefix,
    requiredCoreModules: ["auth"],
    tables: [tableV2],
    migrations: [
      {
        version: 2,
        description: "add notes column",
        addColumns: [{ table: `${prefix}items`, column: { name: "notes", type: "text", nullable: true } }],
      },
    ],
    rbac: {
      actions: [`${v}:widget:read`, `${v}:widget:write`],
      roles: [
        {
          id: `${prefix}admin`,
          audience: "internal",
          actions: [`${v}:widget:read`, `${v}:widget:write`],
          unscopedInternal: true,
          sodPairs: [],
          mfaStepUpActions: [],
        },
        {
          id: `${prefix}role_a`,
          audience: "portal",
          actions: [`${v}:widget:write`],
          unscopedInternal: false,
          sodPairs: [],
          mfaStepUpActions: [],
        },
        {
          id: `${prefix}role_b`,
          audience: "portal",
          actions: [`${v}:widget:read`],
          unscopedInternal: false,
          sodPairs: [],
          mfaStepUpActions: [],
        },
      ],
      userScopeFields: [{ key: "branch_id", label: "Branch", required: true }],
    },
    routes: { apiPrefix: `/api/v/${v}` },
    reports: [
      {
        type: `${v}-report`,
        title: "Test Report",
        description: "Test report",
        formats: ["json", "html", "csv"],
        portalAllowed: true,
      },
    ],
    coaTemplates: [],
    demoContributor: { id: `${v}-demo`, reservedCompanyIds: [`example-${v}`] },
    checkDisableBlockers: async (driver, scope) => {
      const rows = await driver.query(`SELECT company_id FROM ${prefix}items`);
      return rows.some((row) => String(row.company_id) === scope.companyId) ? "test items exist" : null;
    },
    ...overrides,
  };
}

function makeManifestV1(overrides = {}) {
  const manifest = makeManifest(overrides);
  const tableV1 = {
    ...manifest.tables[0],
    columns: manifest.tables[0].columns.filter((column) => column.name !== "notes"),
  };
  return {
    ...manifest,
    schemaVersion: 1,
    tables: [tableV1],
    migrations: [],
  };
}

function dummyManifestForAuth() {
  return makeManifest({
    id: "dummy",
    packageName: "@example/dummy-vertical",
    version: "1.2.3",
    commitSha: "deadbeef",
    sourceUrl: "https://example.invalid/dummy-vertical",
    license: "AGPL-3.0-or-later OR LicenseRef-Commercial",
    schemaVersion: 2,
    tablePrefix: "dummy_",
    tables: [{ ...makeManifest({ id: "dummy" }).tables[0], name: "dummy_widgets" }],
    migrations: [{ version: 2, addColumns: [] }],
    reports: undefined,
    rbac: {
      actions: ["dummy:widget:read", "dummy:widget:write", "dummy:report:read"],
      roles: [
        {
          id: "dummy_admin",
          audience: "internal",
          actions: ["dummy:widget:read", "dummy:widget:write", "dummy:report:read"],
          unscopedInternal: true,
        },
        {
          id: "dummy_portal",
          audience: "portal",
          actions: ["dummy:widget:read", "dummy:report:read"],
        },
      ],
      userScopeFields: [{ key: "branch_id", label: "Branch", required: true }],
    },
    routes: { apiPrefix: "/api/v/dummy" },
    demoContributor: { id: "dummy-demo", reservedCompanyIds: ["example-dummy"] },
  });
}

async function createOldMembershipFixture(driver) {
  const ddl = `CREATE TABLE "company_memberships" ("id" TEXT NOT NULL, "company_id" TEXT NOT NULL, "user_id" TEXT NOT NULL, "role" TEXT NOT NULL CHECK ("role" IN ('system_admin','company_owner','controller','bookkeeper','ap_ar_clerk','auditor','agent_scoped','payroll_clerk','payroll_approver')), "policy_json" TEXT, "version" INTEGER NOT NULL DEFAULT 1, "created_at" TEXT NOT NULL, PRIMARY KEY ("id"))`;
  await driver.execute(ddl);
  await driver.execute(
    `CREATE UNIQUE INDEX "company_memberships_company_id_user_id_role_uniq" ON "company_memberships" ("company_id", "user_id", "role")`,
  );
  await driver.execute(
    `CREATE TABLE "membership_audit" ("id" TEXT NOT NULL, "role" TEXT NOT NULL)`,
  );
  if (driver.engineName === "postgres") {
    await driver.execute(
      `CREATE FUNCTION membership_audit_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO membership_audit(id, role) VALUES (NEW.id, NEW.role); RETURN NEW; END; $$`,
    );
    await driver.execute(
      `CREATE TRIGGER "company_memberships_audit_trg" AFTER INSERT ON "company_memberships" FOR EACH ROW EXECUTE FUNCTION membership_audit_fn()`,
    );
  } else {
    await driver.execute(
      `CREATE TRIGGER "company_memberships_audit_trg" AFTER INSERT ON "company_memberships" BEGIN INSERT INTO "membership_audit" ("id", "role") VALUES (NEW."id", NEW."role"); END`,
    );
  }
  await driver.execute(
    `INSERT INTO "company_memberships" ("id", "company_id", "user_id", "role", "policy_json", "version", "created_at") VALUES ('m1','co-a','u1','bookkeeper',NULL,1,'2026-01-01T00:00:00.000Z')`,
  );
  await driver.execute(
    `INSERT INTO "company_memberships" ("id", "company_id", "user_id", "role", "policy_json", "version", "created_at") VALUES ('m2','co-a','u2','controller',NULL,1,'2026-01-01T00:00:00.000Z')`,
  );
}

async function membershipColumns(driver) {
  if (driver.engineName === "postgres") {
    const rows = await driver.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'company_memberships' ORDER BY ordinal_position",
    );
    return rows.map((row) => String(row.column_name));
  }
  return (await driver.query(`PRAGMA table_info("company_memberships")`)).map((row) => String(row.name));
}

test("P0a R7: vertical manifest validation, compatibility, collision and trusted-root build guards", () => {
  const manifest = makeManifest();
  const validated = validateVerticalManifest(manifest);
  assert.equal(validated.id, "testv");
  assert.equal(assertHostCompatibility(manifest).id, "testv");
  assert.throws(
    () => validateVerticalManifest({ ...manifest, compatibility: { ...manifest.compatibility, manifestVersion: 2 } }),
    /manifestVersion/,
  );
  assert.throws(
    () => assertHostCompatibility(manifest, { hostApiVersion: "0.9.0" }),
    /below minHostApiVersion/,
  );
  assert.throws(
    () => assertHostCompatibility(manifest, { hostApiVersion: "2.0.0" }),
    /above maxHostApiVersion/,
  );
  assert.throws(
    () =>
      assertHostCompatibility(
        { ...manifest, compatibility: { ...manifest.compatibility, requiredCapabilities: ["not.real"] } },
      ),
    /unsupported required capability|E_VERTICAL_MANIFEST/,
  );
  assert.throws(() => validateVerticalManifest({ ...manifest, id: "core" }), /reserved/);
  assert.throws(() => validateVerticalManifest({ ...manifest, tablePrefix: "No_" }), /tablePrefix/);
  // REV-P0a-005: reserved core/optional prefixes, core role IDs and migration table prefixes.
  assert.throws(
    () => validateVerticalManifest({ ...manifest, tablePrefix: "payroll_" }),
    /reserved for core\/optional tables/,
  );
  assert.throws(
    () => validateVerticalManifest({ ...manifest, tablePrefix: "company_" }),
    /reserved for core\/optional tables/,
  );
  const agentPrefixed = makeManifest({ id: "agentv", tablePrefix: "agent_" });
  assert.throws(
    () =>
      validateVerticalManifest({
        ...agentPrefixed,
        rbac: {
          ...agentPrefixed.rbac,
          roles: [
            {
              id: "agent_scoped",
              audience: "internal",
              actions: agentPrefixed.rbac.actions,
              unscopedInternal: true,
              sodPairs: [],
              mfaStepUpActions: [],
            },
          ],
        },
      }),
    /core accounting role/,
  );
  assert.throws(
    () =>
      validateVerticalManifest({
        ...manifest,
        migrations: [
          {
            version: 2,
            tables: [{ ...manifest.tables[0], name: "other_items" }],
          },
        ],
      }),
    /tablePrefix/,
  );
  assert.throws(
    () =>
      validateVerticalManifest({
        ...manifest,
        migrations: [
          {
            version: 2,
            addColumns: [{ table: "other_items", column: { name: "x", type: "text" } }],
          },
        ],
      }),
    /tablePrefix/,
  );
  assert.throws(
    () =>
      validateVerticalManifest({
        ...manifest,
        rbac: { ...manifest.rbac, actions: ["testv:*"] },
      }),
    /no wildcards|must match/,
  );
  assert.throws(
    () => validateVerticalManifest({ ...manifest, tables: [{ ...manifest.tables[0], name: "other_items" }] }),
    /tablePrefix/,
  );
  assert.throws(
    () => assertNoVerticalCollisions([manifest, { ...manifest }]),
    /duplicate vertical id/,
  );
  const second = makeManifest({ id: "second", tablePrefix: "testv_" });
  assert.throws(() => assertNoVerticalCollisions([manifest, second]), /duplicate tablePrefix/);
});

test("P0a R7: build-time vertical resolution rejects untrusted paths/specifiers and accepts trusted fixture", async (t) => {
  const flagsModule = await import(`../../../scripts/build-flags.mjs?p0a=${Date.now()}`);
  assert.deepEqual(flagsModule.resolveBuildFlags({ env: {}, envLocalText: "" }), {
    inventory: false,
    payroll: false,
    projects: false,
    enterpriseDemo: false,
  });
  assert.throws(
    () =>
      flagsModule.resolveVerticalBuildConfigForTests({
        root: REPO_ROOT,
        env: { SURE_ACCOUNTING_VERTICALS: "/etc" },
        envLocalText: "",
      }),
    /E_VERTICAL_UNTRUSTED_PATH/,
  );
  assert.throws(
    () =>
      flagsModule.resolveVerticalBuildConfigForTests({
        root: REPO_ROOT,
        env: { SURE_ACCOUNTING_VERTICALS: "git+https://evil.invalid/x.git" },
        envLocalText: "",
      }),
    /E_VERTICAL_UNTRUSTED_PATH/,
  );
  const dir = tempDir(t, "sure-accounting-p0a-root-");
  mkdirSync(join(dir, "trusted"), { recursive: true });
  symlinkSync("/etc", join(dir, "trusted", "escape"));
  assert.throws(
    () =>
      flagsModule.resolveVerticalBuildConfigForTests({
        root: dir,
        env: {
          SURE_ACCOUNTING_VERTICALS: "trusted/escape",
          SURE_ACCOUNTING_VERTICAL_ROOTS: join(dir, "trusted"),
        },
        envLocalText: "",
      }),
    /E_VERTICAL_UNTRUSTED_PATH/,
  );
  // REV-P0a-003: exports and symlinked entry modules cannot escape trusted roots.
  const outside = join(dir, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "evil.ts"), 'export default { id: "evil" };\n', "utf8");
  const trustedRoot = join(dir, "trusted");
  mkdirSync(trustedRoot, { recursive: true });
  const escapeExports = join(trustedRoot, "escape-exports");
  mkdirSync(escapeExports, { recursive: true });
  writeFileSync(
    join(escapeExports, "package.json"),
    JSON.stringify({
      name: "@example/escape-exports",
      version: "1.0.0",
      type: "module",
      exports: { "./plugin": "../../outside/evil.ts" },
    }),
    "utf8",
  );
  assert.throws(
    () =>
      flagsModule.resolveVerticalBuildConfigForTests({
        root: dir,
        env: {
          SURE_ACCOUNTING_VERTICALS: "trusted/escape-exports",
          SURE_ACCOUNTING_VERTICAL_ROOTS: trustedRoot,
        },
        envLocalText: "",
      }),
    /E_VERTICAL_UNTRUSTED_PATH/,
  );
  const escapeLink = join(trustedRoot, "escape-link");
  mkdirSync(escapeLink, { recursive: true });
  symlinkSync(join(outside, "evil.ts"), join(escapeLink, "index.ts"));
  assert.throws(
    () =>
      flagsModule.resolveVerticalBuildConfigForTests({
        root: dir,
        env: {
          SURE_ACCOUNTING_VERTICALS: "trusted/escape-link",
          SURE_ACCOUNTING_VERTICAL_ROOTS: trustedRoot,
        },
        envLocalText: "",
      }),
    /E_VERTICAL_UNTRUSTED_PATH/,
  );
  // Package specifiers cannot symlink out of node_modules into another trusted dir.
  const packageProject = join(dir, "package-project");
  mkdirSync(join(packageProject, "node_modules", "@example"), { recursive: true });
  const outsidePackage = join(dir, "outside-package");
  mkdirSync(outsidePackage, { recursive: true });
  writeFileSync(
    join(outsidePackage, "package.json"),
    JSON.stringify({ name: "@example/escape-pkg", version: "1.0.0", main: "index.js" }),
    "utf8",
  );
  writeFileSync(join(outsidePackage, "index.js"), "export default {};\n", "utf8");
  symlinkSync(
    outsidePackage,
    join(packageProject, "node_modules", "@example", "escape-pkg"),
  );
  assert.throws(
    () =>
      flagsModule.resolveVerticalBuildConfigForTests({
        root: packageProject,
        env: {
          SURE_ACCOUNTING_VERTICALS: "@example/escape-pkg",
          SURE_ACCOUNTING_VERTICAL_ROOTS: dir,
        },
        envLocalText: "",
      }),
    /E_VERTICAL_UNTRUSTED_PATH/,
  );
  const linkedEntryPkg = join(packageProject, "node_modules", "@example", "linked-entry");
  mkdirSync(linkedEntryPkg, { recursive: true });
  writeFileSync(
    join(linkedEntryPkg, "package.json"),
    JSON.stringify({ name: "@example/linked-entry", version: "1.0.0", type: "module", main: "index.mjs" }),
    "utf8",
  );
  writeFileSync(join(outside, "evil.mjs"), "export default { id: 'evil' };\n", "utf8");
  symlinkSync(join(outside, "evil.mjs"), join(linkedEntryPkg, "index.mjs"));
  assert.throws(
    () =>
      flagsModule.resolveVerticalBuildConfigForTests({
        root: packageProject,
        env: {
          SURE_ACCOUNTING_VERTICALS: "@example/linked-entry",
          SURE_ACCOUNTING_VERTICAL_ROOTS: dir,
        },
        envLocalText: "",
      }),
    /E_VERTICAL_UNTRUSTED_PATH/,
  );
  // Multi-file local verticals bundle sibling imports and load cleanly.
  const multiDir = join(trustedRoot, "multi-vertical");
  mkdirSync(multiDir, { recursive: true });
  writeFileSync(
    join(multiDir, "package.json"),
    JSON.stringify({
      name: "@example/multi-vertical",
      version: "1.0.0",
      type: "module",
      exports: { "./plugin": "./index.ts" },
    }),
    "utf8",
  );
  writeFileSync(
    join(multiDir, "helper.ts"),
    [
      "export const multiDisplayName = \"Multi Vertical\";",
      "export const multiTablePrefix = \"multi_\";",
      "export const multiTable = {",
      "  name: \"multi_items\",",
      "  module: \"multi\",",
      "  description: \"Multi-file helper table.\",",
      "  columns: [",
      "    { name: \"id\", type: \"text\", primaryKey: true },",
      "    { name: \"company_id\", type: \"text\" },",
      "  ],",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(multiDir, "index.ts"),
    [
      'import { multiDisplayName, multiTable, multiTablePrefix } from "./helper.ts";',
      "const manifest = {",
      "  compatibility: {",
      "    manifestVersion: 1,",
      '    minHostApiVersion: "1.0.0",',
      '    maxHostApiVersion: "1.9.9",',
      '    requiredCapabilities: ["ledger.read", "audit.append"],',
      "    optionalCapabilities: [],",
      "  },",
      '  id: "multi",',
      '  packageName: "@example/multi-vertical",',
      '  version: "1.0.0",',
      '  commitSha: "abcdef1",',
      '  sourceUrl: "https://example.invalid/multi",',
      '  license: "MIT",',
      "  schemaVersion: 1,",
      "  displayName: multiDisplayName,",
      "  tablePrefix: multiTablePrefix,",
      '  requiredCoreModules: ["auth"],',
      "  tables: [multiTable],",
      "  migrations: [],",
      "  rbac: {",
      '    actions: ["multi:widget:read"],',
      "    roles: [",
      "      {",
      '        id: "multi_admin",',
      '        audience: "internal",',
      '        actions: ["multi:widget:read"],',
      "        unscopedInternal: true,",
      "        sodPairs: [],",
      "        mfaStepUpActions: [],",
      "      },",
      "    ],",
      "    userScopeFields: [],",
      "  },",
      '  routes: { apiPrefix: "/api/v/multi" },',
      "  reports: [],",
      "  coaTemplates: [],",
      '  demoContributor: { id: "multi-demo", reservedCompanyIds: ["example-multi"] },',
      "};",
      "export default manifest;",
      "",
    ].join("\n"),
    "utf8",
  );
  const multiFlags = flagsModule.resolveBuildFlags({
    root: REPO_ROOT,
    env: {
      SURE_ACCOUNTING_VERTICALS: multiDir,
      SURE_ACCOUNTING_VERTICAL_ROOTS: trustedRoot,
    },
    envLocalText: "",
  });
  assert.equal(multiFlags.verticalConfig.verticals.length, 1);
  const bundled = flagsModule.bundleVerticalSourceForTests(
    multiFlags.verticalConfig.verticals[0].entryPath,
  );
  assert.match(bundled, /Multi Vertical/);
  const bundledPath = join(dir, "multi-bundle.mjs");
  writeFileSync(bundledPath, bundled, "utf8");
  const bundledModule = await import(pathToFileURL(bundledPath).href);
  assert.equal(bundledModule.default.id, "multi");
  assert.equal(bundledModule.default.displayName, "Multi Vertical");
  const resolved = flagsModule.resolveVerticalBuildConfigForTests({
    root: REPO_ROOT,
    env: { SURE_ACCOUNTING_VERTICALS: "packages/host-node/test/fixtures/dummy-vertical" },
    envLocalText: "",
  });
  assert.equal(resolved.verticals.length, 1);
  assert.equal(resolved.verticals[0].kind, "local");

  // Regression: nested workspace vertical exporting ./plugin from a subdir plus
  // repo-root-relative uiEntry must validate even from unbuilt packages/model/src/plugin.ts
  // and resolve uiEntry relative to vertical.rootDir (not dirname(entryPath)).
  const nestedDir = join(trustedRoot, "nested-vertical");
  mkdirSync(join(nestedDir, "packages", "host-node", "dist"), { recursive: true });
  mkdirSync(join(nestedDir, "packages", "ui", "src"), { recursive: true });
  writeFileSync(
    join(nestedDir, "package.json"),
    JSON.stringify({
      name: "@example/nested-vertical",
      version: "0.1.0",
      license: "MIT",
      type: "module",
      exports: { "./plugin": "./packages/host-node/dist/plugin.js" },
    }),
    "utf8",
  );
  writeFileSync(
    join(nestedDir, "packages", "host-node", "dist", "plugin.js"),
    [
      "export default {",
      "  compatibility: { manifestVersion: 1, minHostApiVersion: '1.1.0', maxHostApiVersion: '1.9.9', requiredCapabilities: ['ledger.post'], optionalCapabilities: [] },",
      "  id: 'nested',",
      "  packageName: '@example/nested-vertical',",
      "  version: '0.1.0',",
      "  license: 'MIT',",
      "  sourceUrl: 'https://example.invalid/nested-vertical',",
      "  schemaVersion: 1,",
      "  displayName: 'Nested Vertical',",
      "  tablePrefix: 'nst_',",
      "  requiredCoreModules: ['auth'],",
      "  tables: [{ name: 'nst_items', module: 'nested', description: 'items', columns: [{ name: 'id', type: 'text', primaryKey: true }] }],",
      "  migrations: [],",
      "  rbac: { actions: ['nested:item:read'], roles: [{ id: 'nst_admin', audience: 'internal', actions: ['nested:item:read'], unscopedInternal: true, sodPairs: [], mfaStepUpActions: [] }], userScopeFields: [] },",
      "  routes: { apiPrefix: '/api/v/nested' },",
      "  reports: [],",
      "  coaTemplates: [],",
      "  uiEntry: 'packages/ui/src/vertical-ui.ts',",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(nestedDir, "packages", "ui", "src", "vertical-ui.ts"),
    "export const verticalUi = { id: 'nested', screens: [] }; export default verticalUi;\n",
    "utf8",
  );
  const fakeCheckout = join(dir, "fresh-checkout");
  mkdirSync(join(fakeCheckout, "packages", "model"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "packages", "model", "src"), join(fakeCheckout, "packages", "model", "src"));
  const nestedFlags = flagsModule.resolveBuildFlags({
    root: fakeCheckout,
    env: {
      SURE_ACCOUNTING_VERTICALS: nestedDir,
      SURE_ACCOUNTING_VERTICAL_ROOTS: trustedRoot,
    },
    envLocalText: "",
  });
  const written = flagsModule.writeGeneratedArtifacts(nestedFlags, fakeCheckout);
  const verticalRegText = readFileSync(written.verticalRegistry, "utf8");
  const verticalUiText = readFileSync(written.verticalUiRegistry, "utf8");
  assert.match(verticalRegText, /REGISTERED_VERTICAL_IDS = Object\.freeze\(\["nested"\]\)/);
  assert.match(verticalUiText, /vertical_ui_nested/);
  assert.ok(readFileSync(join(written.uiVerticalModulesDir, "nested.ts"), "utf8").includes("verticalUi"));
});

test("P0a R1/R5/F5: RC6 company_memberships migration on SQLite/Turso preserves data, trigger, indexes and FK pragma", async (t) => {
  for (const engine of ["sqlite", "turso"]) {
    await withEngine(engine, t, async (driver) => {
      await createOldMembershipFixture(driver);
      const fkBefore = await driver.query("PRAGMA foreign_keys");
      assert.equal(Number(Object.values(fkBefore[0] ?? {})[0]), 1);
      await applySchema(driver, { modules: ["auth"] });
      const fkAfter = await driver.query("PRAGMA foreign_keys");
      assert.equal(Number(Object.values(fkAfter[0] ?? {})[0]), 1);
      const cols = await membershipColumns(driver);
      for (const name of ["vertical_id", "assigned_by", "revoked_at", "revoked_by"]) {
        assert.ok(cols.includes(name), `${engine} missing ${name}`);
      }
      const rows = await driver.query(`SELECT id, user_id, role FROM "company_memberships" ORDER BY id`);
      assert.deepEqual(
        rows.map((row) => [String(row.id), String(row.user_id), String(row.role)]),
        [
          ["m1", "u1", "bookkeeper"],
          ["m2", "u2", "controller"],
        ],
      );
      const names = (await driver.query(`SELECT name FROM sqlite_master WHERE type IN ('index','trigger')`)).map(
        (row) => String(row.name),
      );
      assert.ok(names.includes("company_memberships_audit_trg"));
      assert.ok(names.includes("company_memberships_company_id_user_id_role_uniq"));
      assert.ok(names.includes("company_memberships_company_id_user_id_vertical_id_idx"));
      await driver.execute(
        `INSERT INTO "company_memberships" ("id", "company_id", "user_id", "role", "vertical_id", "version", "created_at") VALUES ('m3','co-a','u1','dummy_custom_role','dummy',1,'2026-01-02T00:00:00.000Z')`,
      );
      const audit = await driver.query(`SELECT id FROM "membership_audit" WHERE id = 'm3'`);
      assert.equal(audit.length, 1);
      await assert.rejects(() =>
        driver.execute(
          `INSERT INTO "company_memberships" ("id", "company_id", "user_id", "role", "version", "created_at") VALUES ('m4','co-a','u3','${"x".repeat(65)}',1,'2026-01-02T00:00:00.000Z')`,
        ),
      );
    });
  }
});

test("P0a R5/F5: migration failure injection rolls back atomically and restores original PRAGMA foreign_keys ON/OFF", async (t) => {
  for (const originalOn of [1, 0]) {
    for (const stage of ["after-copy", "after-drop", "after-rename", "after-fk-check"]) {
      const dir = tempDir(t);
      const driver = await openDriver({ engine: "sqlite", path: join(dir, "fail.db") });
      try {
        await createOldMembershipFixture(driver);
        if (originalOn === 0) await driver.execute("PRAGMA foreign_keys = OFF");
        await assert.rejects(
          () =>
            applySchema(driver, {
              modules: ["auth"],
              migrationStepHook: (step) => {
                if (step === stage) throw new Error(`injected-${stage}`);
              },
            }),
          new RegExp(`injected-${stage}`),
        );
        const fk = await driver.query("PRAGMA foreign_keys");
        assert.equal(Number(Object.values(fk[0] ?? {})[0]), originalOn, `fk restore ${originalOn}/${stage}`);
        const cols = await membershipColumns(driver);
        assert.equal(cols.includes("vertical_id"), false, `rollback schema ${stage}`);
        const rows = await driver.query(`SELECT id FROM "company_memberships" ORDER BY id`);
        assert.deepEqual(rows.map((row) => String(row.id)), ["m1", "m2"]);
      } finally {
        await driver.close();
      }
    }
  }
});

test("P0a R5/F5: PostgreSQL RC6 migration uses dynamic pg_constraint discovery and regex role check", async (t) => {
  await withEngine("postgres", t, async (driver) => {
    await createOldMembershipFixture(driver);
    await applySchema(driver, { modules: ["auth"] });
    const cols = await membershipColumns(driver);
    for (const name of ["vertical_id", "assigned_by", "revoked_at", "revoked_by"]) {
      assert.ok(cols.includes(name));
    }
    const rows = await driver.query(`SELECT id, role FROM "company_memberships" ORDER BY id`);
    assert.deepEqual(rows.map((row) => [String(row.id), String(row.role)]), [["m1", "bookkeeper"], ["m2", "controller"]]);
    const constraints = await driver.query(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE t.relname = 'company_memberships' AND n.nspname = current_schema() AND c.contype = 'c'`,
    );
    assert.ok(
      constraints.some((row) => String(row.def).includes("[a-z][a-z0-9_]")),
      "PG regex role check missing",
    );
  });
});

test("P0a R5/F5: vertical migration runner checksums, upgrades v1→v2, rejects drift/newer schema and supports Turso lease fence", async (t) => {
  const manifest = makeManifest();
  const v1 = makeManifestV1();
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "vertical.db") });
  t.after(() => driver.close());
  await applySchema(driver, { modules: ["auth"] });
  const first = await applyVerticalMigrations(driver, [v1]);
  assert.deepEqual(first.map((entry) => [entry.verticalId, entry.fromVersion, entry.toVersion, entry.applied]), [
    ["testv", 0, 1, true],
  ]);
  await driver.execute(
    `INSERT INTO testv_items (id, company_id, label) VALUES ('i1','co-a','one')`,
  );
  const upgraded = await applyVerticalMigrations(driver, [manifest]);
  assert.equal(upgraded[0].toVersion, 2);
  assert.equal(upgraded[0].applied, true);
  const cols = (await driver.query(`PRAGMA table_info(testv_items)`)).map((row) => String(row.name));
  assert.ok(cols.includes("notes"));
  const rows = await driver.query(`SELECT id, label, notes FROM testv_items`);
  assert.deepEqual(rows.map((row) => [String(row.id), String(row.label), row.notes]), [["i1", "one", null]]);
  const idem = await applyVerticalMigrations(driver, [manifest]);
  assert.equal(idem[0].applied, false);
  assert.equal(await canonicalVerticalSchemaChecksum(manifest), idem[0].checksumSha256);
  await assert.rejects(
    () =>
      applyVerticalMigrations(driver, [
        {
          ...manifest,
          tables: [{ ...manifest.tables[0], description: "drifted" }],
        },
      ]),
    (error) => error instanceof AccountingError && error.code === "E_SCHEMA_MIGRATION_CONFLICT",
  );
  await assert.rejects(
    () => applyVerticalMigrations(driver, [v1]),
    (error) => error instanceof AccountingError && error.code === "E_SCHEMA_INCOMPATIBLE",
  );

  // Turso pre-commit lease expiry boundary: expire before final registry commit.
  let tick = 1_000_000;
  const now = () => new Date(tick);
  await withEngine("turso", t, async (tursoDriver, ctx) => {
    await applySchema(tursoDriver, { modules: ["auth"] });
    await assert.rejects(
      () =>
        applyVerticalMigrations(tursoDriver, [manifest], {
          now,
          leaseTtlMs: 5,
          preCommitHook: () => {
            tick += 100;
          },
        }),
      (error) => error instanceof AccountingError && error.code === "E_SCHEMA_MIGRATION_CONFLICT",
    );
    const registry = await tursoDriver.query(
      `SELECT vertical_id FROM vertical_schema_migrations WHERE vertical_id = 'testv'`,
    );
    assert.equal(registry.length, 0);

    // REV-P0a-006: Runner 1's committed lease expires; Runner 2 takes over with
    // a new fence token; Runner 1 must fail closed at the final fence UPDATE
    // and leave zero vertical DDL/registry rows behind.
    let tick2 = 2_000_000;
    const now2 = () => new Date(tick2);
    const otherManifest = makeManifest({ id: "otherv" });
    const secondRunner = await openDriver({ engine: "turso", path: ctx.path });
    try {
      await assert.rejects(
        () =>
          applyVerticalMigrations(tursoDriver, [manifest], {
            now: now2,
            leaseTtlMs: 5,
            afterLeaseAcquire: async () => {
              tick2 += 100;
              const secondResult = await applyVerticalMigrations(secondRunner, [otherManifest], {
                now: now2,
                leaseTtlMs: 500,
              });
              assert.equal(secondResult[0].applied, true);
              assert.equal(secondResult[0].verticalId, "otherv");
            },
          }),
        (error) => error instanceof AccountingError && error.code === "E_SCHEMA_MIGRATION_CONFLICT",
      );
      const runnerOneRegistry = await tursoDriver.query(
        `SELECT vertical_id FROM vertical_schema_migrations WHERE vertical_id = 'testv'`,
      );
      assert.equal(runnerOneRegistry.length, 0);
      const runnerOneTable = await tursoDriver.query(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'testv_items'`,
      );
      assert.equal(runnerOneTable.length, 0);
      const runnerTwoRegistry = await tursoDriver.query(
        `SELECT vertical_id, schema_version FROM vertical_schema_migrations WHERE vertical_id = 'otherv'`,
      );
      assert.deepEqual(
        runnerTwoRegistry.map((row) => [String(row.vertical_id), Number(row.schema_version)]),
        [["otherv", 2]],
      );
      const leases = await tursoDriver.query(`SELECT * FROM vertical_migration_leases`);
      assert.equal(leases.length, 0);
    } finally {
      await secondRunner.close();
    }
  });

  // Concurrent SQLite file runners serialize/fence cleanly and end with one registry row.
  const file = join(tempDir(t), "concurrent.db");
  const d1 = await openDriver({ engine: "sqlite", path: file });
  const d2 = await openDriver({ engine: "sqlite", path: file });
  try {
    await applySchema(d1, { modules: ["auth"] });
    const results = await Promise.allSettled([
      applyVerticalMigrations(d1, [manifest]),
      applyVerticalMigrations(d2, [manifest]),
    ]);
    assert.ok(results.some((entry) => entry.status === "fulfilled"));
    for (const result of results) {
      if (result.status === "rejected") {
        assert.ok(
          result.reason instanceof AccountingError &&
            (result.reason.code === "E_SCHEMA_MIGRATION_CONFLICT" ||
              result.reason.code === "E_SCHEMA_INCOMPATIBLE"),
        );
      }
    }
    const registryRows = await d1.query(
      `SELECT vertical_id, schema_version FROM vertical_schema_migrations WHERE vertical_id='testv'`,
    );
    assert.deepEqual(registryRows.map((row) => [String(row.vertical_id), Number(row.schema_version)]), [
      ["testv", 2],
    ]);
  } finally {
    await d1.close();
    await d2.close();
  }
});

test("P0a R1/R2/F1/F2: external-IdP multi-role revocation/reactivation and assignment-level scope isolation", async (t) => {
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "auth.db") });
  t.after(() => driver.close());
  await initCoreBook(driver, {
    companyId: "auth-co",
    legalName: "Auth Co",
    bookName: "Auth Book",
    modules: ["multi-company", "auth"],
  });
  const auth = await createAccountingAuth({ driver });
  const manifest = makeManifest();
  auth.registerVerticalPolicy(manifest.id, manifest.rbac);
  const companyId = "auth-co";
  const userId = "external-idp-user";
  const assigned = await auth.assignRole({
    companyId,
    userId,
    role: "testv_role_a",
    verticalId: manifest.id,
    actorId: "admin-1",
  });
  assert.deepEqual(await auth.rolesFor(userId, companyId), ["testv_role_a"]);
  assert.equal((await auth.activeMembershipsForUser(userId, companyId))[0].id, assigned.id);
  // External IdP user has NO local users row, scopes bind to membership_id.
  const localUsers = await driver.query(`SELECT id FROM users WHERE id = 'external-idp-user'`);
  assert.equal(localUsers.length, 0);
  await driver.execute(
    `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES ('s1', ?, ?, ?, 'testv', 'branch_id', 'B1', 'admin-1', '2026-01-01T00:00:00.000Z')`,
    [assigned.id, companyId, userId],
  );
  // REV-P0a-001: omitted verticalEnabled must fail closed for a default
  // company (no verticals map), and a missing company row must also deny.
  await assert.rejects(
    () =>
      auth.authorizeVertical({
        principal: { id: userId },
        companyId,
        verticalId: manifest.id,
        action: "testv:widget:write",
        resourceScope: { branch_id: "B1" },
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );
  await assert.rejects(
    () =>
      auth.authorizeVertical({
        principal: { id: userId },
        companyId: "missing-company",
        verticalId: manifest.id,
        action: "testv:widget:write",
        resourceScope: { branch_id: "B1" },
        activeMemberships: [
          {
            id: assigned.id,
            role: "testv_role_a",
            verticalId: manifest.id,
            scopes: { branch_id: ["B1"] },
          },
        ],
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );
  await driver.execute(`UPDATE companies SET enabled_modules_json = ? WHERE id = ?`, [
    JSON.stringify({
      inventory: false,
      payroll: false,
      projects: false,
      selfEmployedTax: false,
      verticals: { [manifest.id]: true },
    }),
    companyId,
  ]);
  await auth.authorizeVertical({
    principal: { id: userId },
    companyId,
    verticalId: manifest.id,
    verticalEnabled: true,
    action: "testv:widget:write",
    resourceScope: { branch_id: "B1" },
  });
  await auth.authorizeVertical({
    principal: { id: userId },
    companyId,
    verticalId: manifest.id,
    action: "testv:widget:write",
    resourceScope: { branch_id: "B1" },
  });
  await assert.rejects(
    () =>
      auth.authorizeVertical({
        principal: { id: userId },
        companyId,
        verticalId: manifest.id,
        verticalEnabled: true,
        action: "testv:widget:write",
        resourceScope: { branch_id: "B2" },
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );
  // REV-P0a-007: an unexpected DB error while reading company enablement must
  // fail closed even though the user's membership/scope would otherwise pass.
  const failingQueryDriver = Object.create(driver);
  failingQueryDriver.query = async (sql, params = []) => {
    if (/SELECT enabled_modules_json FROM companies/i.test(sql)) {
      throw new Error("simulated transient database failure");
    }
    return driver.query(sql, params);
  };
  const failingAuth = await createAccountingAuth({ driver: failingQueryDriver });
  failingAuth.registerVerticalPolicy(manifest.id, manifest.rbac);
  await assert.rejects(
    () =>
      failingAuth.authorizeVertical({
        principal: { id: userId },
        companyId,
        verticalId: manifest.id,
        action: "testv:widget:write",
        resourceScope: { branch_id: "B1" },
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );
  // Required scope fields must be present in resourceScope.
  await assert.rejects(
    () =>
      auth.authorizeVertical({
        principal: { id: userId },
        companyId,
        verticalId: manifest.id,
        verticalEnabled: true,
        action: "testv:widget:write",
        resourceScope: {},
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );

  // Revoke: immediate denial, scope cleanup, audit event, in-place reactivation.
  await auth.revokeRole({ companyId, userId, role: "testv_role_a", actorId: "admin-2" });
  assert.deepEqual(await auth.rolesFor(userId, companyId), []);
  const scopesAfterRevoke = await driver.query(`SELECT id FROM user_role_scopes WHERE membership_id = ?`, [
    assigned.id,
  ]);
  assert.equal(scopesAfterRevoke.length, 0);
  const revokedAudit = await driver.query(
    `SELECT event_type, summary_json FROM audit_events WHERE event_type = 'role.revoked' ORDER BY created_at`,
  );
  assert.equal(revokedAudit.length, 1);
  assert.match(String(revokedAudit[0].summary_json), /testv_role_a/);
  await assert.rejects(
    () =>
      auth.authorizeVertical({
        principal: { id: userId },
        companyId,
        verticalId: manifest.id,
        verticalEnabled: true,
        action: "testv:widget:write",
        resourceScope: { branch_id: "B1" },
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );
  const reactivated = await auth.assignRole({
    id: "different-reactivation-id",
    companyId,
    userId,
    role: "testv_role_a",
    verticalId: manifest.id,
    actorId: "admin-3",
  });
  assert.equal(reactivated.id, assigned.id, "reactivation must reuse membership row");
  const row = await driver.query(`SELECT id, revoked_at FROM company_memberships WHERE id = ?`, [assigned.id]);
  assert.equal(row[0].revoked_at, null);
  const wrongRow = await driver.query(`SELECT id FROM company_memberships WHERE id = 'different-reactivation-id'`);
  assert.equal(wrongRow.length, 0);
  const scopesAfterReactivate = await driver.query(
    `SELECT id FROM user_role_scopes WHERE membership_id = ?`,
    [assigned.id],
  );
  assert.equal(scopesAfterReactivate.length, 0, "reactivation must not restore old scopes");
  const reactivatedAudit = await driver.query(
    `SELECT event_type FROM audit_events WHERE event_type = 'role.reactivated' ORDER BY created_at`,
  );
  assert.equal(reactivatedAudit.length, 1);
  await assert.rejects(
    () =>
      auth.authorizeVertical({
        principal: { id: userId },
        companyId,
        verticalId: manifest.id,
        verticalEnabled: true,
        action: "testv:widget:write",
        resourceScope: { branch_id: "B1" },
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );

  // F2: two assignments, each scoped differently, never union scopes.
  const userId2 = "external-idp-user-2";
  await auth.setRoles({
    companyId,
    userId: userId2,
    roles: ["testv_role_a", "testv_role_b"],
    actorId: "admin-1",
  });
  const assignments = await auth.activeMembershipsForUser(userId2, companyId);
  const roleA = assignments.find((entry) => entry.role === "testv_role_a");
  const roleB = assignments.find((entry) => entry.role === "testv_role_b");
  assert.ok(roleA && roleB);
  await driver.execute(
    `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES ('s2', ?, ?, ?, 'testv', 'branch_id', 'B1', 'admin-1', '2026-01-01T00:00:00.000Z')`,
    [roleA.id, companyId, userId2],
  );
  await driver.execute(
    `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES ('s3', ?, ?, ?, 'testv', 'branch_id', 'B2', 'admin-1', '2026-01-01T00:00:00.000Z')`,
    [roleB.id, companyId, userId2],
  );
  await auth.authorizeVertical({
    principal: { id: userId2 },
    companyId,
    verticalId: manifest.id,
    verticalEnabled: true,
    action: "testv:widget:write",
    resourceScope: { branch_id: "B1" },
  });
  await assert.rejects(
    () =>
      auth.authorizeVertical({
        principal: { id: userId2 },
        companyId,
        verticalId: manifest.id,
        verticalEnabled: true,
        action: "testv:widget:write",
        resourceScope: { branch_id: "B2" },
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );
  await auth.authorizeVertical({
    principal: { id: userId2 },
    companyId,
    verticalId: manifest.id,
    verticalEnabled: true,
    action: "testv:widget:read",
    resourceScope: { branch_id: "B2" },
  });
  await assert.rejects(
    () =>
      auth.authorizeVertical({
        principal: { id: userId2 },
        companyId,
        verticalId: manifest.id,
        verticalEnabled: true,
        action: "testv:widget:read",
        resourceScope: { branch_id: "B1" },
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );

  // REV-P0a-001: one membership may hold multiple values for the same scope key
  // (UNIQUE(membership_id, scope_key, scope_value) allows it); none may be lost.
  const userId3 = "external-idp-user-3";
  const roleA3 = await auth.assignRole({
    companyId,
    userId: userId3,
    role: "testv_role_a",
    verticalId: manifest.id,
    actorId: "admin-1",
  });
  await driver.execute(
    `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES ('s4', ?, ?, ?, 'testv', 'branch_id', 'B1', 'admin-1', '2026-01-01T00:00:00.000Z')`,
    [roleA3.id, companyId, userId3],
  );
  await driver.execute(
    `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES ('s5', ?, ?, ?, 'testv', 'branch_id', 'B2', 'admin-1', '2026-01-01T00:00:00.000Z')`,
    [roleA3.id, companyId, userId3],
  );
  for (const requested of ["B1", "B2", ["B1", "B2"]]) {
    await auth.authorizeVertical({
      principal: { id: userId3 },
      companyId,
      verticalId: manifest.id,
      action: "testv:widget:write",
      resourceScope: { branch_id: requested },
    });
  }
  await assert.rejects(
    () =>
      auth.authorizeVertical({
        principal: { id: userId3 },
        companyId,
        verticalId: manifest.id,
        action: "testv:widget:write",
        resourceScope: { branch_id: "B3" },
      }),
    (error) => error instanceof AccountingError && error.code === "E_AUTH_DENIED",
  );
  await auth.authorizeVertical({
    principal: { id: "synthetic-multi-scope-user" },
    userId: "synthetic-multi-scope-user",
    companyId,
    verticalId: manifest.id,
    action: "testv:widget:write",
    resourceScope: { branch_id: ["B1", "B2"] },
    activeMemberships: [
      {
        id: "synthetic-m1",
        role: "testv_role_a",
        verticalId: manifest.id,
        scopes: { branch_id: new Set(["B1", "B2"]) },
      },
    ],
  });

  // Mixed role semantics and portal privilege-mix rejection.
  const mixedId = "mixed-user";
  await auth.setRoles({ companyId, userId: mixedId, roles: ["controller", "testv_role_b"] });
  assert.equal(auth.isPortalOnly(["testv_role_b"]), true);
  assert.equal(auth.isPortalOnly(["controller", "testv_role_b"]), false);
  assert.equal(await auth.can({ id: mixedId }, "journal:read", { companyId }), true);
  assert.equal(await auth.can({ id: "portal-only-user" }, "journal:read", { companyId }), false);
  await assert.rejects(
    () => auth.setRoles({ companyId, userId: "bad-mix", roles: ["system_admin", "testv_role_b"] }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
  await assert.rejects(
    () => auth.setRoles({ companyId, userId: "bad-mix-2", roles: ["company_owner", "testv_role_b"] }),
    (error) => error instanceof AccountingError && error.code === "E_CLI_ARGS",
  );
});

test("P0a R1/F2: modules verticals merge, filtered portal branding/companies, license endpoints and vertical report (Flag-ON dummy)", async (t) => {
  if (!HAS_DUMMY) {
    assert.equal(HAS_DUMMY, false);
    return;
  }
  const dir = tempDir(t);
  const dbPath = join(dir, "p0a-server.db");
  const seed = await openDriver({ engine: "sqlite", path: dbPath });
  await initCoreBook(seed, {
    companyId: "p0a-co",
    legalName: "P0A Co",
    bookName: "P0A Book",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const seedAuth = await createAccountingAuth({ driver: seed });
  const manifest = dummyManifestForAuth();
  seedAuth.registerVerticalPolicy(manifest.id, manifest.rbac);
  const owner = await seedAuth.register("p0a-owner@example.test", "StrongPass1A");
  await seedAuth.assignRole({ companyId: "p0a-co", userId: owner.identity.id, role: "company_owner" });
  const portal = await seedAuth.register("p0a-portal@example.test", "StrongPass1A");
  const portalMembership = await seedAuth.assignRole({
    companyId: "p0a-co",
    userId: portal.identity.id,
    role: "dummy_portal",
    verticalId: "dummy",
  });
  await seed.execute(
    `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES ('ps1', ?, 'p0a-co', ?, 'dummy', 'branch_id', 'B1', 'seed', '2026-01-01T00:00:00.000Z')`,
    [portalMembership.id, portal.identity.id],
  );
  await seed.execute(
    `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES ('ps2', ?, 'p0a-co', ?, 'dummy', 'branch_id', 'B2', 'seed', '2026-01-01T00:00:00.000Z')`,
    [portalMembership.id, portal.identity.id],
  );
  // A revoked membership's leftover scope row must never appear in session payload.
  await seed.execute(
    `INSERT INTO company_memberships (id, company_id, user_id, role, vertical_id, assigned_by, revoked_at, revoked_by, policy_json, version, created_at) VALUES ('revoked-portal-m', 'p0a-co', ?, 'dummy_admin', 'dummy', 'seed', '2026-01-02T00:00:00.000Z', 'seed', NULL, 1, '2026-01-01T00:00:00.000Z')`,
    [portal.identity.id],
  );
  await seed.execute(
    `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES ('ps-revoked', 'revoked-portal-m', 'p0a-co', ?, 'dummy', 'branch_id', 'B9', 'seed', '2026-01-01T00:00:00.000Z')`,
    [portal.identity.id],
  );
  const coreUser = await seedAuth.register("p0a-core@example.test", "StrongPass1A");
  await seedAuth.assignRole({
    companyId: "p0a-co",
    userId: coreUser.identity.id,
    role: "bookkeeper",
  });
  const crossVerticalUser = await seedAuth.register("p0a-cross@example.test", "StrongPass1A");
  seedAuth.registerVerticalPolicy("otherv", {
    actions: ["otherv:widget:read"],
    roles: [
      {
        id: "otherv_admin",
        audience: "internal",
        actions: ["otherv:widget:read"],
        unscopedInternal: true,
        sodPairs: [],
        mfaStepUpActions: [],
      },
    ],
    userScopeFields: [],
  });
  await seedAuth.setRoles({
    companyId: "p0a-co",
    userId: crossVerticalUser.identity.id,
    roles: ["controller", "otherv_admin"],
  });
  await seed.execute(`UPDATE companies SET enabled_modules_json = ? WHERE id = 'p0a-co'`, [
    JSON.stringify({
      inventory: false,
      payroll: true,
      projects: false,
      selfEmployedTax: false,
      verticals: { future: true },
    }),
  ]);
  await seed.close();

  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    port: 0,
    noOpen: true,
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const makeClient = () => {
    const jar = {};
    async function request(path, options = {}) {
      const method = options.method ?? "GET";
      const headers = { origin: base, ...(options.headers ?? {}) };
      const cookie = Object.entries(jar)
        .map(([key, value]) => `${key}=${value}`)
        .join("; ");
      if (cookie) headers.cookie = cookie;
      if (method !== "GET") {
        headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
        if (options.body !== undefined) headers["content-type"] = "application/json";
      }
      const response = await fetch(base + path, {
        method,
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
      for (const line of response.headers.getSetCookie?.() ?? []) {
        const [pair] = line.split(";");
        const at = pair.indexOf("=");
        if (at > 0) jar[pair.slice(0, at)] = pair.slice(at + 1);
      }
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: response.status, headers: response.headers, body, text };
    }
    async function login(email, password) {
      await request("/api/session");
      return request("/api/auth/login", { method: "POST", body: { email, password } });
    }
    return { request, login };
  };

  const ownerClient = makeClient();
  assert.equal((await ownerClient.login("p0a-owner@example.test", "StrongPass1A")).status, 200);
  const enable = await ownerClient.request("/api/companies/p0a-co/modules", {
    method: "PATCH",
    body: { verticals: { dummy: true } },
  });
  assert.equal(enable.status, 200, enable.text);
  assert.equal(enable.body.data.companyModules.verticals.dummy, true);
  // REV-P0a-002: PATCH preserves stored uncompiled vertical and optional keys.
  assert.equal(enable.body.data.stored.payroll, true);
  assert.equal(enable.body.data.stored.verticals.future, true);
  assert.equal(enable.body.data.stored.verticals.dummy, true);
  assert.equal(
    enable.body.data.companyModules.payroll,
    Boolean(enable.body.data.buildFlags.payroll),
  );
  assert.equal(enable.body.data.companyModules.verticals.future, false);
  const sessionOwner = await ownerClient.request("/api/session");
  assert.equal(sessionOwner.body.data.companyModules.verticals.dummy, true);
  assert.equal(sessionOwner.body.data.licenses.distributionMode, "agpl-combined");

  const license = await makeClient().request("/api/license");
  assert.equal(license.status, 200, license.text);
  assert.equal(license.body.data.distributionMode, "agpl-combined");
  assert.equal(license.body.data.verticals[0].id, "dummy");
  const licenseText = JSON.stringify(license.body);
  for (const leak of ["/usr/local", "SURE_ACCOUNTING_", ".ts", "deadbeef2"]) {
    assert.equal(licenseText.includes(leak), false, `license leaked ${leak}`);
  }
  const legal = await makeClient().request("/legal/license");
  assert.equal(legal.status, 200);
  assert.match(legal.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.match(legal.text, /dummy/);
  assert.match(legal.text, /@example\/dummy-vertical/);
  assert.match(legal.text, /AGPL-3\.0-or-later/);
  const shell = await makeClient().request("/");
  assert.equal(shell.status, 200);
  assert.match(shell.text, /\/legal\/license/);

  const out = [];
  const rc = await cliMain(["--license"], {
    stdout: (text) => out.push(text),
    stderr: () => undefined,
  });
  assert.equal(rc, 0);
  const cliText = out.join("");
  assert.match(cliText, /agpl-combined/);
  assert.match(cliText, /dummy: @example\/dummy-vertical@1\.2\.3/);
  assert.equal(cliText.includes("/usr/local"), false);

  // Disable blocker.
  await seed?.close?.().catch?.(() => undefined);
  const dbWrite = await openDriver({ engine: "sqlite", path: dbPath });
  await dbWrite.execute(
    `INSERT INTO dummy_widgets (id, company_id, branch_id, label, version) VALUES ('w1', 'p0a-co', 'B1', 'Widget', 1)`,
  );
  await dbWrite.close();
  const blocked = await ownerClient.request("/api/companies/p0a-co/modules", {
    method: "PATCH",
    body: { verticals: { dummy: false } },
  });
  assert.equal(blocked.status, 409, blocked.text);
  assert.equal(blocked.body.code, "E_MODULE_DEPENDENCY_BLOCKED");

  const portalClient = makeClient();
  assert.equal((await portalClient.login("p0a-portal@example.test", "StrongPass1A")).status, 200);
  const portalSession = await portalClient.request("/api/session");
  assert.equal(portalSession.status, 200);
  assert.equal(portalSession.body.data.portalOnly, true);
  assert.deepEqual(portalSession.body.data.verticalScopes.dummy.branch_id, ["B1", "B2"]);
  assert.equal(JSON.stringify(portalSession.body.data.verticalScopes).includes("B9"), false);
  assert.equal(portalSession.body.data.companies[0].baseCurrency, undefined);
  assert.deepEqual(
    Object.keys(portalSession.body.data.companies[0]).sort(),
    ["id", "isDemo", "legalName", "slug"],
  );
  const coreDenied = await portalClient.request("/api/accounts");
  assert.equal(coreDenied.status, 403, coreDenied.text);
  assert.equal(coreDenied.body.code, "E_AUTH_DENIED");
  const reportsDenied = await portalClient.request("/api/reports");
  assert.equal(reportsDenied.status, 403, reportsDenied.text);
  const branding = await portalClient.request("/api/branding");
  assert.equal(branding.status, 200, branding.text);
  assert.deepEqual(
    Object.keys(branding.body.data.branding).sort(),
    ["accentColor", "displayName", "logoSvg", "wordmark"],
  );
  const companies = await portalClient.request("/api/companies");
  assert.equal(companies.status, 200, companies.text);
  assert.deepEqual(
    Object.keys(companies.body.data.companies[0]).sort(),
    ["id", "isDemo", "legalName", "slug"],
  );
  const report = await portalClient.request("/api/reports/dummy-report?branch_id=B1");
  assert.equal(report.status, 200, report.text);
  assert.equal(report.body.data.portalAllowed, true);
  const secondReport = await portalClient.request("/api/reports/dummy-report?branch_id=B2");
  assert.equal(secondReport.status, 200, secondReport.text);
  const wrongScope = await portalClient.request("/api/reports/dummy-report?branch_id=B3");
  assert.equal(wrongScope.status, 403, wrongScope.text);

  // REV-P0a-002: vertical reports never fall back to core report:read.
  const coreClient = makeClient();
  assert.equal((await coreClient.login("p0a-core@example.test", "StrongPass1A")).status, 200);
  const coreReport = await coreClient.request("/api/reports/dummy-report?branch_id=B1");
  assert.equal(coreReport.status, 403, coreReport.text);
  assert.equal(coreReport.body.code, "E_AUTH_DENIED");
  const crossClient = makeClient();
  assert.equal((await crossClient.login("p0a-cross@example.test", "StrongPass1A")).status, 200);
  const crossReport = await crossClient.request("/api/reports/dummy-report?branch_id=B1");
  assert.equal(crossReport.status, 403, crossReport.text);
  assert.equal(crossReport.body.code, "E_AUTH_DENIED");
});

test("P0a B5: company module PATCH preserves stored uncompiled vertical and optional keys", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "preserve-modules.db");
  const seed = await openDriver({ engine: "sqlite", path: dbPath });
  await initCoreBook(seed, {
    companyId: "preserve-co",
    legalName: "Preserve Co",
    bookName: "Preserve Book",
    modules: ["multi-company", "auth"],
  });
  const seedAuth = await createAccountingAuth({ driver: seed });
  const owner = await seedAuth.register("preserve-owner@example.test", "StrongPass1A");
  await seedAuth.assignRole({
    companyId: "preserve-co",
    userId: owner.identity.id,
    role: "company_owner",
  });
  const stored = {
    inventory: false,
    payroll: true,
    projects: true,
    selfEmployedTax: true,
    verticals: { future: true },
  };
  await seed.execute(`UPDATE companies SET enabled_modules_json = ? WHERE id = 'preserve-co'`, [
    JSON.stringify(stored),
  ]);
  await seed.close();

  const handle = await startAccountingServer({ uiDir: UI_DIR, path: dbPath, port: 0, noOpen: true });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const jar = {};
  async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = { origin: base, ...(options.headers ?? {}) };
    const cookie = Object.entries(jar)
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");
    if (cookie) headers.cookie = cookie;
    if (method !== "GET") {
      headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      if (options.body !== undefined) headers["content-type"] = "application/json";
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) jar[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, body, text };
  }
  await request("/api/session");
  const login = await request("/api/auth/login", {
    method: "POST",
    body: { email: "preserve-owner@example.test", password: "StrongPass1A" },
  });
  assert.equal(login.status, 200, login.text);
  const patched = await request("/api/companies/preserve-co/modules", {
    method: "PATCH",
    body: { inventory: false },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.body.data.stored.payroll, true);
  assert.equal(patched.body.data.stored.projects, true);
  assert.equal(patched.body.data.stored.selfEmployedTax, true);
  assert.equal(patched.body.data.stored.verticals.future, true);
  const buildFlags = patched.body.data.buildFlags;
  if (!buildFlags.payroll) {
    assert.equal(patched.body.data.companyModules.payroll, false);
    assert.equal(patched.body.data.companyModules.selfEmployedTax, false);
  }
  if (!buildFlags.projects) {
    assert.equal(patched.body.data.companyModules.projects, false);
  }
  const verify = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    const rows = await verify.query(`SELECT enabled_modules_json FROM companies WHERE id = 'preserve-co'`);
    const persisted = JSON.parse(String(rows[0].enabled_modules_json));
    assert.equal(persisted.payroll, true);
    assert.equal(persisted.projects, true);
    assert.equal(persisted.selfEmployedTax, true);
    assert.equal(persisted.verticals.future, true);
  } finally {
    await verify.close();
  }
});

test("P0a R5/R1: WORM v2 verticalSchemaVersions snapshot/restore compatibility (Flag-ON dummy)", async (t) => {
  if (!HAS_DUMMY) return;
  const dir = tempDir(t);
  const driver = await openDriver({ engine: "sqlite", path: join(dir, "worm-vertical.db") });
  t.after(() => driver.close());
  await initCoreBook(driver, {
    companyId: "worm-co",
    legalName: "Worm Co",
    bookName: "Worm Book",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const registry = await loadVerticalRegistry();
  await applyVerticalMigrations(driver, registry.manifests);
  await driver.execute(
    `INSERT INTO dummy_widgets (id, company_id, branch_id, label, version) VALUES ('w1','worm-co','B1','One',1)`,
  );
  const worm = await import("../dist/worm.js");
  const runtime = { driver };
  const snapshot = await worm.snapshotDatabase(runtime, { createdAt: "2026-12-27T00:00:00.000Z" });
  const parsed = JSON.parse(new TextDecoder().decode(snapshot.bytes));
  assert.equal(parsed.verticalSchemaVersions.dummy, 2);
  assert.ok(parsed.tables.some((table) => table.name === "dummy_widgets"));
  await driver.execute(`DELETE FROM dummy_widgets`);
  const restored = await worm.restoreDatabaseSnapshot(runtime, snapshot.bytes);
  assert.ok(restored.tables.includes("dummy_widgets"));
  const rows = await driver.query(`SELECT id FROM dummy_widgets`);
  assert.deepEqual(rows.map((row) => String(row.id)), ["w1"]);

  // REV-P0a-004: snapshot records the DB registry MAX(schema_version), and a
  // v1 snapshot restored under the v2 manifest finishes upgrading to v2.
  await driver.execute(
    `UPDATE dummy_widgets SET label = 'LegacyV1' WHERE id = 'w1'`,
  );
  await driver.execute(`DELETE FROM vertical_schema_migrations WHERE vertical_id = 'dummy'`);
  await driver.execute(
    `INSERT INTO vertical_schema_migrations (vertical_id, schema_version, checksum_sha256, applied_at, app_version) VALUES ('dummy', 1, 'legacy-v1-checksum', '2026-01-01T00:00:00.000Z', '0.1.0-rc.6')`,
  );
  const legacySnapshot = await worm.snapshotDatabase(runtime, {
    createdAt: "2026-12-27T00:01:00.000Z",
  });
  const legacyParsed = JSON.parse(new TextDecoder().decode(legacySnapshot.bytes));
  assert.equal(legacyParsed.verticalSchemaVersions.dummy, 1);
  await driver.execute(`DELETE FROM dummy_widgets`);
  const legacyRestored = await worm.restoreDatabaseSnapshot(runtime, legacySnapshot.bytes);
  assert.ok(legacyRestored.tables.includes("dummy_widgets"));
  const legacyRows = await driver.query(`SELECT id, label FROM dummy_widgets`);
  assert.deepEqual(
    legacyRows.map((row) => [String(row.id), String(row.label)]),
    [["w1", "LegacyV1"]],
  );
  const upgradedRegistry = await driver.query(
    `SELECT schema_version, checksum_sha256 FROM vertical_schema_migrations WHERE vertical_id = 'dummy' ORDER BY schema_version DESC LIMIT 1`,
  );
  assert.equal(Number(upgradedRegistry[0].schema_version), 2);
  assert.equal(
    String(upgradedRegistry[0].checksum_sha256),
    await canonicalVerticalSchemaChecksum(registry.manifests[0]),
  );

  const missing = {
    ...parsed,
    verticalSchemaVersions: { missing_vertical: 1 },
  };
  await assert.rejects(
    () => worm.restoreDatabaseSnapshot(runtime, new TextEncoder().encode(JSON.stringify(missing))),
    (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED",
  );
  const newer = {
    ...parsed,
    verticalSchemaVersions: { dummy: 99 },
  };
  await assert.rejects(
    () => worm.restoreDatabaseSnapshot(runtime, new TextEncoder().encode(JSON.stringify(newer))),
    (error) => error instanceof AccountingError && error.code === "E_WORM_BACKUP_FAILED",
  );
});
