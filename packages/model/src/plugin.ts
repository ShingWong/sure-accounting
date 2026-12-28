// SPDX-License-Identifier: MIT
// Vertical plugin manifest v1: pure TypeScript, zero runtime dependencies.
// Capability ports are clean least-privilege wiring contracts, not a JS
// process sandbox; embedded plugins are trusted executable code vetted at
// build/provision time.

import type { ColumnSpec, TableSpec } from "./tables.js";

export const HOST_VERTICAL_API_VERSION = "1.0.0" as const;

export const VERTICAL_CAPABILITIES = Object.freeze([
  "ledger.post",
  "ledger.read",
  "trust.assert",
  "subledger.invoice",
  "subledger.bill",
  "subledger.job",
  "documents.render",
  "vault.seal",
  "audit.append",
  "demo.contribute",
  "inventory.port",
  "payroll.port",
  "projects.port",
] as const);

export type VerticalCapability = (typeof VERTICAL_CAPABILITIES)[number];

export interface VerticalCompatibility {
  readonly manifestVersion: 1;
  readonly minHostApiVersion: string;
  readonly maxHostApiVersion?: string;
  readonly requiredCapabilities: readonly VerticalCapability[];
  readonly optionalCapabilities?: readonly VerticalCapability[];
}

export interface VerticalRoleDef {
  readonly id: string;
  readonly audience: "internal" | "portal";
  readonly actions: readonly string[];
  readonly unscopedInternal?: boolean;
  readonly sodPairs?: readonly (readonly [string, string])[];
  readonly mfaStepUpActions?: readonly string[];
}

export interface VerticalScopeField {
  readonly key: string;
  readonly label?: string;
  readonly required?: boolean;
}

export interface VerticalRbac {
  readonly actions: readonly string[];
  readonly roles: readonly VerticalRoleDef[];
  readonly userScopeFields?: readonly VerticalScopeField[];
}

export interface VerticalPublicRouteSpec {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly maxBodyBytes: number;
  readonly contentTypes: readonly string[];
  readonly rateLimit: { readonly max: number; readonly windowMs: number };
  readonly antiSpam: boolean;
}

export interface VerticalRoutes {
  readonly apiPrefix: string;
  readonly publicPrefix?: string;
  readonly publicRoutes?: readonly VerticalPublicRouteSpec[];
}

export interface VerticalReportMeta {
  readonly type: string;
  readonly title: string;
  readonly description: string;
  readonly formats: readonly ("html" | "json" | "csv")[];
  readonly portalAllowed: boolean;
}

export interface VerticalCoaTemplateRef {
  readonly id: string;
  readonly name?: string;
  readonly path?: string;
}

export interface VerticalDemoContributor {
  readonly id: string;
  readonly reservedCompanyIds: readonly string[];
}

export interface VerticalColumnAddition {
  readonly table: string;
  readonly column: ColumnSpec;
}

export interface VerticalSchemaMigrationStep {
  readonly version: number;
  readonly description?: string;
  readonly addColumns?: readonly VerticalColumnAddition[];
  readonly tables?: readonly TableSpec[];
  readonly statements?:
    | readonly string[]
    | Readonly<Partial<Record<"sqlite" | "turso" | "postgres", readonly string[]>>>;
}

export interface SureVerticalManifest {
  readonly compatibility: VerticalCompatibility;
  readonly id: string;
  readonly packageName: string;
  readonly version: string;
  readonly commitSha?: string;
  readonly sourceUrl: string;
  readonly license: string;
  readonly schemaVersion: number;
  readonly displayName: string;
  readonly tablePrefix: string;
  readonly requiredCoreModules: readonly ("subledgers" | "advanced-gl" | "auth")[];
  readonly tables: readonly TableSpec[];
  readonly migrations?: readonly VerticalSchemaMigrationStep[];
  readonly rbac: VerticalRbac;
  readonly routes: VerticalRoutes;
  readonly reports?: readonly VerticalReportMeta[];
  readonly coaTemplates?: readonly VerticalCoaTemplateRef[];
  readonly demoContributor?: VerticalDemoContributor;
  readonly checkDisableBlockers?: (
    driver: unknown,
    scope: { readonly companyId: string; readonly bookId: string },
  ) => Promise<string | null> | string | null;
}

export interface VerticalHostValidationContext {
  readonly hostApiVersion?: string;
  readonly supportedCapabilities?: readonly VerticalCapability[];
}

const RESERVED_MODULE_IDS = new Set([
  "core",
  "auth",
  "worm",
  "subledgers",
  "advanced-gl",
  "ai",
  "multi-company",
  "inventory",
  "payroll",
  "projects",
  "selfEmployedTax",
]);

const RESERVED_TABLE_PREFIXES = new Set([
  "payroll_",
  "inventory_",
  "project_",
  "company_",
  "user_",
  "vertical_",
  "sure_",
  "worm_",
  "audit_",
  "invoice_",
  "bill_",
  "vendor_",
  "customer_",
  "sales_",
  "accounting_",
  "metadata_",
  "scheduled_",
  "ai_",
  "cost_",
  "payment_",
  "tax_",
]);

const CORE_ACCOUNTING_ROLES = new Set([
  "system_admin",
  "company_owner",
  "controller",
  "bookkeeper",
  "ap_ar_clerk",
  "auditor",
  "agent_scoped",
  "payroll_clerk",
  "payroll_approver",
]);

const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const PACKAGE_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const TABLE_PREFIX_RE = /^[a-z][a-z0-9]{1,11}_$/;
const ROLE_RE = /^[a-z][a-z0-9_]{1,63}$/;
const CAPABILITY_SET = new Set<string>(VERTICAL_CAPABILITIES);
const REQUIRED_MODULES = new Set(["subledgers", "advanced-gl", "auth"]);
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function fail(message: string, details?: Record<string, unknown>): never {
  throw new Error(`E_VERTICAL_MANIFEST: ${message}${details ? ` ${JSON.stringify(details)}` : ""}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseVersion(value: unknown, label: string): [number, number, number] {
  if (typeof value !== "string" || !SEMVER_RE.test(value)) {
    fail(`${label} must be a strict semver x.y.z string`);
  }
  const [major, minor, patch] = value.split(".").map(Number) as [number, number, number];
  return [major, minor, patch];
}

function compareVersion(a: [number, number, number], b: [number, number, number]): number {
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! !== b[index]!) return a[index]! < b[index]! ? -1 : 1;
  }
  return 0;
}

function validateString(value: unknown, label: string, max = 256): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    fail(`${label} must be a non-empty string (max ${max})`);
  }
  return value.trim();
}

function validateStringArray(value: unknown, label: string, allowEmpty = true): readonly string[] {
  if (!Array.isArray(value)) fail(`${label} must be an array`);
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      fail(`${label} entries must be non-empty strings`);
    }
    out.push(entry.trim());
  }
  if (!allowEmpty && out.length === 0) fail(`${label} must not be empty`);
  return Object.freeze(out);
}

function validateTableSpec(value: unknown, label: string): TableSpec {
  if (!isRecord(value)) fail(`${label} must be a TableSpec object`);
  const name = validateString(value.name, `${label}.name`, 128);
  if (!Array.isArray(value.columns) || value.columns.length === 0) {
    fail(`${label}.columns must be a non-empty array`);
  }
  const indexes = value.indexes;
  if (indexes !== undefined && !Array.isArray(indexes)) fail(`${label}.indexes must be an array`);
  const description = typeof value.description === "string" ? value.description : "";
  return Object.freeze({
    ...(value as unknown as TableSpec),
    name,
    description,
  });
}

export function validateVerticalManifest(manifest: unknown): SureVerticalManifest {
  if (!isRecord(manifest)) fail("manifest must be an object");
  const compatibility = manifest.compatibility;
  if (!isRecord(compatibility)) fail("compatibility is required");
  if (compatibility.manifestVersion !== 1) fail("compatibility.manifestVersion must be 1");
  const minVersion = validateString(compatibility.minHostApiVersion, "compatibility.minHostApiVersion", 32);
  parseVersion(minVersion, "compatibility.minHostApiVersion");
  if (compatibility.maxHostApiVersion !== undefined) {
    const maxVersion = validateString(compatibility.maxHostApiVersion, "compatibility.maxHostApiVersion", 32);
    parseVersion(maxVersion, "compatibility.maxHostApiVersion");
    if (compareVersion(parseVersion(minVersion, "min"), parseVersion(maxVersion, "max")) > 0) {
      fail("compatibility.maxHostApiVersion must be >= minHostApiVersion");
    }
  }
  const requiredCapabilities = compatibility.requiredCapabilities;
  if (!Array.isArray(requiredCapabilities)) fail("compatibility.requiredCapabilities must be an array");
  for (const cap of requiredCapabilities) {
    if (typeof cap !== "string" || !CAPABILITY_SET.has(cap)) {
      fail(`unsupported required capability "${String(cap)}"`);
    }
  }
  if (compatibility.optionalCapabilities !== undefined) {
    if (!Array.isArray(compatibility.optionalCapabilities)) {
      fail("compatibility.optionalCapabilities must be an array");
    }
    for (const cap of compatibility.optionalCapabilities) {
      if (typeof cap !== "string" || !CAPABILITY_SET.has(cap)) {
        fail(`unsupported optional capability "${String(cap)}"`);
      }
    }
  }

  const id = validateString(manifest.id, "id", 32);
  if (!ID_RE.test(id)) fail(`id "${id}" must match ${ID_RE}`);
  if (RESERVED_MODULE_IDS.has(id)) fail(`id "${id}" is reserved for a core/optional module ID`);
  const packageName = validateString(manifest.packageName, "packageName", 214);
  if (!PACKAGE_RE.test(packageName)) fail(`packageName "${packageName}" is not a valid npm package name`);
  const version = validateString(manifest.version, "version", 64);
  const commitSha = manifest.commitSha === undefined
    ? undefined
    : validateString(manifest.commitSha, "commitSha", 64);
  if (commitSha !== undefined && !/^[0-9a-f]{7,64}$/.test(commitSha)) {
    fail("commitSha must be lowercase hexadecimal (7..64 chars)");
  }
  const sourceUrl = validateString(manifest.sourceUrl, "sourceUrl", 512);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(sourceUrl);
  } catch {
    fail("sourceUrl must be a valid https URL");
  }
  if (parsedUrl.protocol !== "https:") fail("sourceUrl must use https");
  const license = validateString(manifest.license, "license", 200);
  const displayName = validateString(manifest.displayName, "displayName", 120);
  if (!Number.isInteger(manifest.schemaVersion) || Number(manifest.schemaVersion) < 1) {
    fail("schemaVersion must be a positive integer");
  }
  const tablePrefix = validateString(manifest.tablePrefix, "tablePrefix", 16);
  if (!TABLE_PREFIX_RE.test(tablePrefix)) fail(`tablePrefix "${tablePrefix}" must match ${TABLE_PREFIX_RE}`);
  if (RESERVED_TABLE_PREFIXES.has(tablePrefix)) {
    fail(`tablePrefix "${tablePrefix}" is reserved for core/optional tables`);
  }
  if (!Array.isArray(manifest.requiredCoreModules)) fail("requiredCoreModules must be an array");
  const requiredCoreModules: Array<"subledgers" | "advanced-gl" | "auth"> = [];
  for (const moduleName of manifest.requiredCoreModules) {
    if (typeof moduleName !== "string" || !REQUIRED_MODULES.has(moduleName)) {
      fail(`unsupported required core module "${String(moduleName)}"`);
    }
    if (!requiredCoreModules.includes(moduleName as never)) {
      requiredCoreModules.push(moduleName as never);
    }
  }
  if (!Array.isArray(manifest.tables)) fail("tables must be an array");
  const tables = manifest.tables.map((table, index) => validateTableSpec(table, `tables[${index}]`));
  const tableNames = new Set<string>();
  for (const table of tables) {
    if (!table.name.startsWith(tablePrefix)) {
      fail(`table "${table.name}" must start with tablePrefix "${tablePrefix}"`);
    }
    if (tableNames.has(table.name)) fail(`duplicate table "${table.name}"`);
    tableNames.add(table.name);
  }
  const migrations = manifest.migrations === undefined
    ? undefined
    : Array.isArray(manifest.migrations)
      ? manifest.migrations.map((step, index) => {
          if (!isRecord(step)) fail(`migrations[${index}] must be an object`);
          if (!Number.isInteger(step.version) || Number(step.version) < 1) {
            fail(`migrations[${index}].version must be a positive integer`);
          }
          return Object.freeze({ ...(step as unknown as VerticalSchemaMigrationStep) });
        })
      : fail("migrations must be an array");
  if (migrations && migrations.length > 0) {
    let previous = 0;
    const migrationTableNames = new Set<string>();
    for (const step of migrations as readonly VerticalSchemaMigrationStep[]) {
      if (step.version <= previous) fail("migrations must be in strictly increasing version order");
      previous = step.version;
      if (step.tables !== undefined) {
        if (!Array.isArray(step.tables)) fail(`migrations[${step.version}].tables must be an array`);
        for (const rawTable of step.tables) {
          const migrationTable = validateTableSpec(
            rawTable,
            `migrations[${step.version}].tables[].name`,
          );
          if (!migrationTable.name.startsWith(tablePrefix)) {
            fail(
              `migration table "${migrationTable.name}" must start with tablePrefix "${tablePrefix}"`,
            );
          }
          if (migrationTableNames.has(migrationTable.name)) {
            fail(`duplicate migration table "${migrationTable.name}"`);
          }
          migrationTableNames.add(migrationTable.name);
        }
      }
      if (step.addColumns !== undefined) {
        if (!Array.isArray(step.addColumns)) fail(`migrations[${step.version}].addColumns must be an array`);
        for (const addition of step.addColumns) {
          if (!addition || typeof addition.table !== "string" || !addition.table.startsWith(tablePrefix)) {
            fail(
              `migration addColumns table "${String(addition?.table)}" must start with tablePrefix "${tablePrefix}"`,
            );
          }
        }
      }
    }
  }

  if (!isRecord(manifest.rbac)) fail("rbac is required");
  const rbacActions = validateStringArray(manifest.rbac.actions, "rbac.actions", false);
  const actionRe = new RegExp(`^${id}:[a-z0-9_]+(:[a-z0-9_]+)?$`);
  const actionSet = new Set<string>();
  for (const action of rbacActions) {
    if (!actionRe.test(action)) {
      fail(`rbac action "${action}" must match ${actionRe} (no wildcards)`);
    }
    if (actionSet.has(action)) fail(`duplicate rbac action "${action}"`);
    actionSet.add(action);
  }
  if (!Array.isArray(manifest.rbac.roles)) fail("rbac.roles must be an array");
  const roleIds = new Set<string>();
  const rolePrefixRe = new RegExp(`^${tablePrefix}[a-z0-9_]+$`);
  const roles: VerticalRoleDef[] = [];
  for (const rawRole of manifest.rbac.roles) {
    if (!isRecord(rawRole)) fail("rbac.roles entries must be objects");
    const roleId = validateString(rawRole.id, "rbac.roles[].id", 64);
    if (!rolePrefixRe.test(roleId) || !ROLE_RE.test(roleId)) {
      fail(`role "${roleId}" must start with "${tablePrefix}" and match ${ROLE_RE}`);
    }
    if (CORE_ACCOUNTING_ROLES.has(roleId)) {
      fail(`role "${roleId}" collides with a core accounting role`);
    }
    if (RESERVED_MODULE_IDS.has(roleId)) fail(`role "${roleId}" collides with a reserved role`);
    if (roleIds.has(roleId)) fail(`duplicate role "${roleId}"`);
    roleIds.add(roleId);
    if (rawRole.audience !== "internal" && rawRole.audience !== "portal") {
      fail(`role "${roleId}" audience must be internal or portal`);
    }
    const roleActions = validateStringArray(rawRole.actions, `role "${roleId}" actions`, false);
    for (const action of roleActions) {
      if (!actionSet.has(action)) fail(`role "${roleId}" action "${action}" is not declared in rbac.actions`);
    }
    if (rawRole.sodPairs !== undefined) {
      if (!Array.isArray(rawRole.sodPairs)) fail(`role "${roleId}" sodPairs must be an array`);
    }
    if (rawRole.mfaStepUpActions !== undefined) {
      const stepUp = validateStringArray(rawRole.mfaStepUpActions, `role "${roleId}" mfaStepUpActions`);
      for (const action of stepUp) {
        if (!actionSet.has(action)) fail(`role "${roleId}" mfaStepUpActions references undeclared action "${action}"`);
      }
    }
    roles.push(Object.freeze({
      ...(rawRole as unknown as VerticalRoleDef),
      id: roleId,
      actions: Object.freeze(roleActions),
    }));
  }
  if (manifest.rbac.userScopeFields !== undefined) {
    if (!Array.isArray(manifest.rbac.userScopeFields)) fail("rbac.userScopeFields must be an array");
    for (const field of manifest.rbac.userScopeFields) {
      if (!isRecord(field) || typeof field.key !== "string" || !/^[a-z][a-z0-9_]{1,31}$/.test(field.key)) {
        fail("rbac.userScopeFields[].key must match ^[a-z][a-z0-9_]{1,31}$");
      }
    }
  }

  if (!isRecord(manifest.routes)) fail("routes is required");
  if (manifest.routes.apiPrefix !== `/api/v/${id}`) {
    fail(`routes.apiPrefix must be exactly /api/v/${id}`);
  }
  if (manifest.routes.publicPrefix !== undefined) {
    if (typeof manifest.routes.publicPrefix !== "string" || manifest.routes.publicPrefix !== `/public/${id}`) {
      fail(`routes.publicPrefix must be exactly /public/${id}`);
    }
  }
  if (manifest.routes.publicRoutes !== undefined) {
    if (!Array.isArray(manifest.routes.publicRoutes)) fail("routes.publicRoutes must be an array");
    for (const route of manifest.routes.publicRoutes) {
      if (!isRecord(route)) fail("routes.publicRoutes entries must be objects");
      if (route.method !== "GET" && route.method !== "POST") fail("public route method must be GET or POST");
      if (typeof route.path !== "string" || !route.path.startsWith("/")) fail("public route path must start with /");
      if (!Number.isInteger(route.maxBodyBytes) || Number(route.maxBodyBytes) < 1) fail("public route maxBodyBytes must be positive integer");
      if (!Array.isArray(route.contentTypes) || route.contentTypes.length === 0) fail("public route contentTypes must be non-empty");
      if (!isRecord(route.rateLimit) || !Number.isInteger(route.rateLimit.max) || !Number.isInteger(route.rateLimit.windowMs)) {
        fail("public route rateLimit requires integer max and windowMs");
      }
      if (typeof route.antiSpam !== "boolean") fail("public route antiSpam must be boolean");
    }
  }

  if (manifest.reports !== undefined) {
    if (!Array.isArray(manifest.reports)) fail("reports must be an array");
    const reportTypes = new Set<string>();
    for (const report of manifest.reports) {
      if (!isRecord(report)) fail("reports entries must be objects");
      const type = validateString(report.type, "reports[].type", 128);
      if (reportTypes.has(type)) fail(`duplicate report type "${type}"`);
      reportTypes.add(type);
      validateString(report.title, "reports[].title", 200);
      validateString(report.description, "reports[].description", 500);
      if (!Array.isArray(report.formats) || report.formats.length === 0) fail("reports[].formats must be non-empty");
      if (typeof report.portalAllowed !== "boolean") fail("reports[].portalAllowed must be boolean");
    }
  }
  if (manifest.coaTemplates !== undefined && !Array.isArray(manifest.coaTemplates)) {
    fail("coaTemplates must be an array");
  }
  if (manifest.demoContributor !== undefined) {
    if (!isRecord(manifest.demoContributor)) fail("demoContributor must be an object");
    validateString(manifest.demoContributor.id, "demoContributor.id", 64);
    validateStringArray(manifest.demoContributor.reservedCompanyIds, "demoContributor.reservedCompanyIds");
  }
  if (manifest.checkDisableBlockers !== undefined && typeof manifest.checkDisableBlockers !== "function") {
    fail("checkDisableBlockers must be a function");
  }

  return Object.freeze({
    ...(manifest as unknown as SureVerticalManifest),
    id,
    packageName,
    version,
    ...(commitSha !== undefined ? { commitSha } : {}),
    sourceUrl,
    license,
    displayName,
    tablePrefix,
    schemaVersion: Number(manifest.schemaVersion),
    requiredCoreModules: Object.freeze(requiredCoreModules),
    tables: Object.freeze(tables),
    ...(migrations ? { migrations: Object.freeze(migrations) } : {}),
    compatibility: Object.freeze({
      ...(compatibility as unknown as VerticalCompatibility),
      requiredCapabilities: Object.freeze([...requiredCapabilities] as VerticalCapability[]),
      ...(compatibility.optionalCapabilities !== undefined
        ? { optionalCapabilities: Object.freeze([...compatibility.optionalCapabilities] as VerticalCapability[]) }
        : {}),
    }),
    rbac: Object.freeze({
      actions: Object.freeze(rbacActions),
      roles: Object.freeze(roles),
      ...(manifest.rbac.userScopeFields !== undefined
        ? { userScopeFields: Object.freeze([...(manifest.rbac.userScopeFields as VerticalScopeField[])]) }
        : {}),
    }),
    routes: Object.freeze({ ...(manifest.routes as unknown as VerticalRoutes) }),
  });
}

export function assertHostCompatibility(
  manifestInput: unknown,
  context: VerticalHostValidationContext = {},
): SureVerticalManifest {
  const manifest = validateVerticalManifest(manifestInput);
  const hostVersionRaw = context.hostApiVersion ?? HOST_VERTICAL_API_VERSION;
  const hostVersion = parseVersion(hostVersionRaw, "hostApiVersion");
  const min = parseVersion(manifest.compatibility.minHostApiVersion, "minHostApiVersion");
  if (compareVersion(hostVersion, min) < 0) {
    fail(`host API ${hostVersionRaw} is below minHostApiVersion ${manifest.compatibility.minHostApiVersion}`);
  }
  if (manifest.compatibility.maxHostApiVersion !== undefined) {
    const max = parseVersion(manifest.compatibility.maxHostApiVersion, "maxHostApiVersion");
    if (compareVersion(hostVersion, max) > 0) {
      fail(`host API ${hostVersionRaw} is above maxHostApiVersion ${manifest.compatibility.maxHostApiVersion}`);
    }
  }
  const supported = new Set<string>(context.supportedCapabilities ?? VERTICAL_CAPABILITIES);
  for (const cap of manifest.compatibility.requiredCapabilities) {
    if (!supported.has(cap)) fail(`host does not support required capability "${cap}"`);
  }
  return manifest;
}

export function assertNoVerticalCollisions(manifests: readonly unknown[]): readonly SureVerticalManifest[] {
  if (!Array.isArray(manifests)) fail("manifests must be an array");
  const ids = new Set<string>();
  const prefixes = new Set<string>();
  const apiPrefixes = new Set<string>();
  const publicPrefixes = new Set<string>();
  const roles = new Set<string>();
  const actions = new Set<string>();
  const reportTypes = new Set<string>();
  const demoIds = new Set<string>();
  const reservedCompanies = new Set<string>();
  const validated: SureVerticalManifest[] = [];
  for (const raw of manifests) {
    const manifest = validateVerticalManifest(raw);
    if (ids.has(manifest.id)) fail(`duplicate vertical id "${manifest.id}"`);
    ids.add(manifest.id);
    if (prefixes.has(manifest.tablePrefix)) fail(`duplicate tablePrefix "${manifest.tablePrefix}"`);
    prefixes.add(manifest.tablePrefix);
    if (apiPrefixes.has(manifest.routes.apiPrefix)) fail(`duplicate apiPrefix "${manifest.routes.apiPrefix}"`);
    apiPrefixes.add(manifest.routes.apiPrefix);
    if (manifest.routes.publicPrefix !== undefined) {
      if (publicPrefixes.has(manifest.routes.publicPrefix)) {
        fail(`duplicate publicPrefix "${manifest.routes.publicPrefix}"`);
      }
      publicPrefixes.add(manifest.routes.publicPrefix);
    }
    for (const role of manifest.rbac.roles) {
      if (roles.has(role.id)) fail(`duplicate role id "${role.id}"`);
      roles.add(role.id);
    }
    for (const action of manifest.rbac.actions) {
      if (actions.has(action)) fail(`duplicate action id "${action}"`);
      actions.add(action);
    }
    for (const report of manifest.reports ?? []) {
      if (reportTypes.has(report.type)) fail(`duplicate report type "${report.type}"`);
      reportTypes.add(report.type);
    }
    if (manifest.demoContributor?.id) {
      if (demoIds.has(manifest.demoContributor.id)) {
        fail(`duplicate demo contributor id "${manifest.demoContributor.id}"`);
      }
      demoIds.add(manifest.demoContributor.id);
      for (const companyId of manifest.demoContributor.reservedCompanyIds) {
        if (reservedCompanies.has(companyId)) fail(`duplicate reserved demo company id "${companyId}"`);
        reservedCompanies.add(companyId);
      }
    }
    validated.push(manifest);
  }
  return Object.freeze(validated);
}
