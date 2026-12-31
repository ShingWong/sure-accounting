// SPDX-License-Identifier: MIT
// Vertical plugin manifest v1: pure TypeScript, zero runtime dependencies.
// Capability ports are clean least-privilege wiring contracts, not a JS
// process sandbox; embedded plugins are trusted executable code vetted at
// build/provision time.

import { TABLES, type ColumnSpec, type TableSpec } from "./tables.js";

import { createHash } from "node:crypto";

export const HOST_VERTICAL_API_VERSION = "1.1.0" as const;

export const VERTICAL_CAPABILITIES = Object.freeze([
  "ledger.post",
  "ledger.read",
  "trust.assert",
  "subledger.invoice",
  "subledger.bill",
  "subledger.job",
  "subledger.payment",
  "subledger.bank",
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
  readonly allowedHeaders?: readonly string[];
  readonly passRawBody?: boolean;
  readonly responseMode?: "json" | "html";
  readonly cspPolicy?: string;
  readonly rateLimitKey?: "ip" | "ip+params";
}

export interface PeriodCloseBlockerFinding {
  readonly code: string;
  readonly severity: "block" | "warn";
  readonly message: string;
  readonly count?: number;
}

export interface PeriodCloseBlockerContext {
  readonly tx: unknown;
  readonly companyId: string;
  readonly bookId: string;
  readonly actorId?: string | null;
  readonly actorRoles?: readonly string[];
  readonly now?: Date;
}

export interface PeriodCloseBlockerInput {
  readonly periodId: string;
  readonly periodName: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly status: "soft_closed" | "hard_closed" | "year_end_close";
  readonly actor?: string | null;
  readonly actorRoles?: readonly string[];
}

export type PeriodCloseBlockerHook = (
  ctx: PeriodCloseBlockerContext,
  input: PeriodCloseBlockerInput,
) => Promise<readonly PeriodCloseBlockerFinding[]> | readonly PeriodCloseBlockerFinding[];

export interface VerticalPaymentLinkProvider {
  readonly verticalId?: string;
  readonly priority?: number;
  resolveInvoicePaymentLink(input: any): Promise<any> | any;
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
  readonly checkPeriodCloseBlockers?: PeriodCloseBlockerHook;
  readonly periodCloseBlockerHook?: PeriodCloseBlockerHook;
  readonly paymentLinkProvider?: VerticalPaymentLinkProvider;
  /** Optional additive host ports hook for Mode A compiled vertical routes. */
  readonly createRoutes?: (ports: any) => unknown;
  /** Optional host public-route handler factory for Mode A/B public routes. */
  readonly createPublicRoutes?: (ports: any) => unknown;
  /** Optional additive build-time UI entry path relative to the vertical root. */
  readonly uiEntry?: string;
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

const PUBLIC_PARAM_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

function validatePublicRoutePath(value: string): void {
  const normalized = value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
  if (!normalized.startsWith("/")) fail("public route path must start with /");
  if (normalized.length > 512 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    fail("public route path contains invalid characters");
  }
  const seen = new Set<string>();
  for (const segment of normalized.split("/").slice(1)) {
    if (segment.length === 0) fail("public route path must not contain empty segments");
    if (segment.startsWith(":")) {
      const name = segment.slice(1);
      if (!PUBLIC_PARAM_RE.test(name)) fail(`public route path parameter ":${name}" is invalid`);
      if (seen.has(name)) fail(`public route path contains duplicate parameter ":${name}"`);
      seen.add(name);
    } else if (segment.includes(":")) {
      fail(`public route path segment "${segment}" mixes static text and parameters`);
    } else if (!/^[A-Za-z0-9._-]+$/.test(segment) || segment === "." || segment === "..") {
      fail(`public route path segment "${segment}" is invalid`);
    }
  }
}

function validateCspPolicy(value: string): void {
  const directives = new Map<string, string[]>();
  for (const raw of value.split(";")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const name = parts.shift()!.toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(name)) fail(`CSP directive "${name}" is invalid`);
    directives.set(name, parts.map((token) => token.toLowerCase()));
  }
  for (const required of ["frame-ancestors", "object-src", "base-uri"]) {
    const values = directives.get(required);
    if (!values || !values.includes("'none'")) {
      fail(`CSP must contain "${required} 'none'"`);
    }
  }
  const defaultSrc = directives.get("default-src");
  if (!defaultSrc) fail("CSP must declare default-src explicitly");
  const forbiddenDefault = ["*", "http:", "data:", "'unsafe-inline'", "'unsafe-eval'"];
  for (const token of defaultSrc) {
    if (
      forbiddenDefault.some(
        (bad) =>
          token === bad ||
          token.includes("*") ||
          (bad === "http:" && token.startsWith("http:")) ||
          (bad === "data:" && token.startsWith("data:")),
      )
    ) {
      fail(`CSP default-src must not contain "${token}"`);
    }
  }
  const scriptSrc = directives.get("script-src");
  if (scriptSrc) {
    for (const token of scriptSrc) {
      if (
        token === "*" ||
        token.includes("*") ||
        token === "http:" ||
        token.startsWith("http:") ||
        token === "'unsafe-eval'"
      ) {
        fail(`CSP script-src must not contain "${token}"`);
      }
    }
  }
}

function validateTableSpec(value: unknown, label: string): TableSpec {
  if (!isRecord(value)) fail(`${label} must be a TableSpec object`);
  const name = validateString(value.name, `${label}.name`, 128);
  if (!Array.isArray(value.columns) || value.columns.length === 0) {
    fail(`${label}.columns must be a non-empty array`);
  }
  const columnNames = new Set<string>();
  for (const [index, column] of value.columns.entries()) {
    if (!isRecord(column)) fail(`${label}.columns[${index}] must be an object`);
    if (typeof column.name !== "string" || column.name.trim().length === 0) {
      fail(`${label}.columns[${index}].name must be a non-empty string`);
    }
    if (columnNames.has(column.name)) fail(`${label} has duplicate column "${column.name}"`);
    columnNames.add(column.name);
  }
  const indexes = value.indexes;
  if (indexes !== undefined) {
    if (!Array.isArray(indexes)) fail(`${label}.indexes must be an array`);
    for (const [index, entry] of indexes.entries()) {
      if (!isRecord(entry)) fail(`${label}.indexes[${index}] must be an object`);
      if (!Array.isArray(entry.columns) || entry.columns.length === 0) {
        fail(`${label}.indexes[${index}].columns must be a non-empty array`);
      }
      for (const column of entry.columns) {
        if (typeof column !== "string" || !columnNames.has(column)) {
          fail(`${label}.indexes[${index}] references unknown column "${String(column)}"`);
        }
      }
    }
  }
  const foreignKeys: unknown[] | undefined = value.foreignKeys as unknown[] | undefined;
  if (foreignKeys !== undefined) {
    if (!Array.isArray(foreignKeys)) fail(`${label}.foreignKeys must be an array`);
    for (const [index, raw] of foreignKeys.entries()) {
      if (!isRecord(raw)) fail(`${label}.foreignKeys[${index}] must be an object`);
      if (raw.name !== undefined && (typeof raw.name !== "string" || raw.name.trim().length === 0)) {
        fail(`${label}.foreignKeys[${index}].name must be a non-empty string`);
      }
      if (!Array.isArray(raw.columns) || raw.columns.length === 0) {
        fail(`${label}.foreignKeys[${index}].columns must be a non-empty array`);
      }
      for (const column of raw.columns) {
        if (typeof column !== "string" || !columnNames.has(column)) {
          fail(`${label}.foreignKeys[${index}] references unknown local column "${String(column)}"`);
        }
      }
      if (!isRecord(raw.references)) fail(`${label}.foreignKeys[${index}].references is required`);
      if (typeof raw.references.table !== "string" || raw.references.table.trim().length === 0) {
        fail(`${label}.foreignKeys[${index}].references.table must be a non-empty string`);
      }
      if (
        !Array.isArray(raw.references.columns) ||
        raw.references.columns.length !== raw.columns.length ||
        raw.references.columns.some((column) => typeof column !== "string" || column.trim().length === 0)
      ) {
        fail(`${label}.foreignKeys[${index}].references.columns must match local columns length`);
      }
      if (
        raw.onDelete !== undefined &&
        raw.onDelete !== "CASCADE" &&
        raw.onDelete !== "RESTRICT" &&
        raw.onDelete !== "SET NULL"
      ) {
        fail(`${label}.foreignKeys[${index}].onDelete must be CASCADE, RESTRICT or SET NULL`);
      }
    }
  }
  const uniqueConstraints: unknown[] | undefined = value.uniqueConstraints as unknown[] | undefined;
  if (uniqueConstraints !== undefined) {
    if (!Array.isArray(uniqueConstraints)) fail(`${label}.uniqueConstraints must be an array`);
    for (const [index, raw] of uniqueConstraints.entries()) {
      if (!isRecord(raw)) fail(`${label}.uniqueConstraints[${index}] must be an object`);
      if (raw.name !== undefined && (typeof raw.name !== "string" || raw.name.trim().length === 0)) {
        fail(`${label}.uniqueConstraints[${index}].name must be a non-empty string`);
      }
      if (!Array.isArray(raw.columns) || raw.columns.length === 0) {
        fail(`${label}.uniqueConstraints[${index}].columns must be a non-empty array`);
      }
      for (const column of raw.columns) {
        if (typeof column !== "string" || !columnNames.has(column)) {
          fail(`${label}.uniqueConstraints[${index}] references unknown column "${String(column)}"`);
        }
      }
    }
  }
  const checks: unknown[] | undefined = value.checks as unknown[] | undefined;
  if (checks !== undefined) {
    if (!Array.isArray(checks)) fail(`${label}.checks must be an array`);
    for (const [index, raw] of checks.entries()) {
      if (typeof raw === "string") {
        if (raw.trim().length === 0) fail(`${label}.checks[${index}] must not be empty`);
        continue;
      }
      if (!isRecord(raw)) fail(`${label}.checks[${index}] must be a string or dialect object`);
      const allowed = new Set(["sqlite", "turso", "postgres", "sql"]);
      const keys = Object.keys(raw).filter((key) => raw[key] !== undefined);
      if (keys.length === 0) fail(`${label}.checks[${index}] must declare at least one SQL dialect`);
      for (const key of keys) {
        if (!allowed.has(key)) fail(`${label}.checks[${index}] has unknown dialect "${key}"`);
        if (typeof raw[key] !== "string" || String(raw[key]).trim().length === 0) {
          fail(`${label}.checks[${index}].${key} must be a non-empty string`);
        }
      }
    }
  }
  const description = typeof value.description === "string" ? value.description : "";
  return Object.freeze({
    ...(value as unknown as TableSpec),
    name,
    description,
    ...(foreignKeys !== undefined ? { foreignKeys: Object.freeze([...foreignKeys]) } : {}),
    ...(uniqueConstraints !== undefined ? { uniqueConstraints: Object.freeze([...uniqueConstraints]) } : {}),
    ...(checks !== undefined ? { checks: Object.freeze([...checks]) } : {}),
  }) as TableSpec;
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
  const allTableColumns = new Map<string, Set<string>>();
  for (const coreTable of TABLES) {
    allTableColumns.set(coreTable.name, new Set(coreTable.columns.map((column) => column.name)));
  }
  for (const table of tables) {
    allTableColumns.set(table.name, new Set(table.columns.map((column) => column.name)));
  }
  for (const table of tables) {
    for (const foreign of table.foreignKeys ?? []) {
      const parentColumns = allTableColumns.get(foreign.references.table);
      if (!parentColumns) {
        fail(`table "${table.name}" foreign key references unknown table "${foreign.references.table}"`);
      }
      for (const column of foreign.references.columns) {
        if (!parentColumns.has(column)) {
          fail(
            `table "${table.name}" foreign key references unknown column "${foreign.references.table}.${column}"`,
          );
        }
      }
    }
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
      validatePublicRoutePath(route.path);
      if (!Number.isInteger(route.maxBodyBytes) || Number(route.maxBodyBytes) < 1) fail("public route maxBodyBytes must be positive integer");
      if (!Array.isArray(route.contentTypes) || route.contentTypes.length === 0) fail("public route contentTypes must be non-empty");
      if (!isRecord(route.rateLimit) || !Number.isInteger(route.rateLimit.max) || !Number.isInteger(route.rateLimit.windowMs)) {
        fail("public route rateLimit requires integer max and windowMs");
      }
      if (typeof route.antiSpam !== "boolean") fail("public route antiSpam must be boolean");
      if (route.allowedHeaders !== undefined) {
        if (!Array.isArray(route.allowedHeaders)) fail("public route allowedHeaders must be an array");
        const forbidden = new Set(["cookie", "authorization", "proxy-authorization", "x-forwarded-for", "x-forwarded-proto", "host", "set-cookie", "x-real-ip"]);
        const seenHeaders = new Set<string>();
        for (const raw of route.allowedHeaders) {
          if (typeof raw !== "string" || !/^[A-Za-z0-9-]+$/.test(raw) || raw.length > 100) {
            fail("public route allowedHeaders entries must be valid HTTP header names");
          }
          const lower = raw.toLowerCase();
          if (forbidden.has(lower)) fail(`public route allowedHeaders must not include forbidden header "${lower}"`);
          if (seenHeaders.has(lower)) fail(`public route allowedHeaders contains duplicate header "${lower}"`);
          seenHeaders.add(lower);
        }
      }
      if (route.passRawBody !== undefined && typeof route.passRawBody !== "boolean") {
        fail("public route passRawBody must be boolean");
      }
      if (route.responseMode !== undefined && route.responseMode !== "json" && route.responseMode !== "html") {
        fail("public route responseMode must be json or html");
      }
      if (route.cspPolicy !== undefined) {
        if (typeof route.cspPolicy !== "string" || route.cspPolicy.trim().length === 0 || /[\r\n]/.test(route.cspPolicy)) {
          fail("public route cspPolicy must be a single-line non-empty string");
        }
        validateCspPolicy(route.cspPolicy);
      }
      if (route.rateLimitKey !== undefined && route.rateLimitKey !== "ip" && route.rateLimitKey !== "ip+params") {
        fail("public route rateLimitKey must be ip or ip+params");
      }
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
  if (manifest.checkPeriodCloseBlockers !== undefined && typeof manifest.checkPeriodCloseBlockers !== "function") {
    fail("checkPeriodCloseBlockers must be a function");
  }
  if (manifest.periodCloseBlockerHook !== undefined && typeof manifest.periodCloseBlockerHook !== "function") {
    fail("periodCloseBlockerHook must be a function");
  }
  if (manifest.paymentLinkProvider !== undefined) {
    if (!isRecord(manifest.paymentLinkProvider) || typeof manifest.paymentLinkProvider.resolveInvoicePaymentLink !== "function") {
      fail("paymentLinkProvider must expose resolveInvoicePaymentLink(input)");
    }
    if (manifest.paymentLinkProvider.verticalId !== undefined && typeof manifest.paymentLinkProvider.verticalId !== "string") {
      fail("paymentLinkProvider.verticalId must be a string");
    }
    if (
      manifest.paymentLinkProvider.priority !== undefined &&
      (typeof manifest.paymentLinkProvider.priority !== "number" || !Number.isFinite(manifest.paymentLinkProvider.priority))
    ) {
      fail("paymentLinkProvider.priority must be a finite number");
    }
  }
  if (manifest.createRoutes !== undefined && typeof manifest.createRoutes !== "function") {
    fail("createRoutes must be a function");
  }
  if (manifest.createPublicRoutes !== undefined && typeof manifest.createPublicRoutes !== "function") {
    fail("createPublicRoutes must be a function");
  }
  if (manifest.uiEntry !== undefined) {
    validateString(manifest.uiEntry, "uiEntry", 256);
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
    const publicRoutes = manifest.routes.publicRoutes ?? [];
    for (let leftIndex = 0; leftIndex < publicRoutes.length; leftIndex += 1) {
      const left = publicRoutes[leftIndex]!;
      for (let rightIndex = leftIndex + 1; rightIndex < publicRoutes.length; rightIndex += 1) {
        const right = publicRoutes[rightIndex]!;
        if (left.method !== right.method) continue;
        const leftPath = left.path.length > 1 && left.path.endsWith("/") ? left.path.slice(0, -1) : left.path;
        const rightPath = right.path.length > 1 && right.path.endsWith("/") ? right.path.slice(0, -1) : right.path;
        if (leftPath === rightPath) {
          fail(`duplicate public route ${left.method} "${leftPath}"`);
        }
        const leftSegments = leftPath.split("/").slice(1);
        const rightSegments = rightPath.split("/").slice(1);
        const leftHasParam = leftSegments.some((segment) => segment.startsWith(":"));
        const rightHasParam = rightSegments.some((segment) => segment.startsWith(":"));
        if (!leftHasParam || !rightHasParam || leftSegments.length !== rightSegments.length) continue;
        let compatible = true;
        for (let index = 0; index < leftSegments.length; index += 1) {
          const leftSegment = leftSegments[index]!;
          const rightSegment = rightSegments[index]!;
          const leftParam = leftSegment.startsWith(":");
          const rightParam = rightSegment.startsWith(":");
          if (!leftParam && !rightParam && leftSegment !== rightSegment) {
            compatible = false;
            break;
          }
        }
        if (compatible) {
          fail(
            `ambiguous parameterized public routes ${left.method} "${leftPath}" and "${rightPath}"`,
          );
        }
      }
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

// Exact rational helpers kept local so source-level loading by the build-time
// manifest validator never needs relative .js -> .ts source resolution.
const SERVICE_I64_MIN = -(1n << 63n);
const SERVICE_I64_MAX = (1n << 63n) - 1n;

function serviceGcd(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a === 0n ? 1n : a;
}

function normalizeRational(value: { num: bigint; denom: bigint }): { num: bigint; denom: bigint } {
  let num = value.num;
  let denom = value.denom;
  if (num < SERVICE_I64_MIN || num > SERVICE_I64_MAX || denom < SERVICE_I64_MIN || denom > SERVICE_I64_MAX) {
    throw new RangeError("E_NUMERIC_OVERFLOW: signed 64-bit overflow");
  }
  if (denom === 0n) throw new RangeError("E_NUMERIC_OVERFLOW: zero denominator");
  if (denom < 0n) {
    num = -num;
    denom = -denom;
  }
  if (num === 0n) return { num: 0n, denom: 1n };
  const divisor = serviceGcd(num, denom);
  const reducedNum = num / divisor;
  const reducedDenom = denom / divisor;
  if (reducedNum < SERVICE_I64_MIN || reducedNum > SERVICE_I64_MAX || reducedDenom < SERVICE_I64_MIN || reducedDenom > SERVICE_I64_MAX) {
    throw new RangeError("E_NUMERIC_OVERFLOW: signed 64-bit overflow");
  }
  return { num: reducedNum, denom: reducedDenom };
}

function parseServiceInteger(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError(`E_CLI_ARGS: ${label} must be an exact safe integer`);
    return BigInt(value);
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) return BigInt(value.trim());
  throw new TypeError(`E_CLI_ARGS: ${label} must be an exact integer`);
}

function parseRational(value: unknown, label: string): { num: bigint; denom: bigint } {
  if (typeof value === "bigint") return normalizeRational({ num: value, denom: 1n });
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`E_CLI_ARGS: ${label} must be an exact integer, decimal or rational`);
    }
    return normalizeRational({ num: BigInt(value), denom: 1n });
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (text.length === 0 || text.length > 256) throw new TypeError(`E_CLI_ARGS: ${label} is missing or too long`);
    const slash = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/.exec(text);
    if (slash) {
      const denom = BigInt(slash[2]!);
      if (denom === 0n) throw new TypeError(`E_CLI_ARGS: ${label} denominator must be non-zero`);
      return normalizeRational({ num: BigInt(slash[1]!), denom });
    }
    const decimal = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/.exec(text);
    if (!decimal) throw new TypeError(`E_CLI_ARGS: ${label} must be a decimal or exact rational string`);
    const sign = decimal[1] === "-" ? -1n : 1n;
    const whole = decimal[2] ?? "0";
    const fraction = decimal[2] !== undefined ? (decimal[3] ?? "") : decimal[4]!;
    return normalizeRational({ num: sign * BigInt(`${whole}${fraction}`), denom: 10n ** BigInt(fraction.length) });
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const pair =
      "num" in record && "denom" in record
        ? [record.num, record.denom]
        : "valueNum" in record && "valueDenom" in record
          ? [record.valueNum, record.valueDenom]
          : null;
    if (pair) {
      const num = parseServiceInteger(pair[0], `${label}.num`);
      const denom = parseServiceInteger(pair[1], `${label}.denom`);
      if (denom === 0n) throw new TypeError(`E_CLI_ARGS: ${label} denominator must be non-zero`);
      return normalizeRational({ num, denom });
    }
  }
  throw new TypeError(`E_CLI_ARGS: ${label} must be an exact number, decimal string or rational`);
}

export type ServiceJournalDirection = "debit" | "credit";

export interface CanonicalServiceJournalSplit {
  readonly accountCode: string;
  readonly denom: string;
  readonly direction: ServiceJournalDirection;
  readonly memo: string;
  readonly num: string;
}

export interface CanonicalServiceJournalPayload {
  readonly bookId: string;
  readonly companyId: string;
  readonly currency: string;
  readonly description: string;
  readonly entryDate: string;
  readonly sourceEventId: string;
  readonly splits: readonly CanonicalServiceJournalSplit[];
  readonly verticalId: string;
}

export interface ServiceJournalSplitInput {
  readonly accountCode?: unknown;
  readonly account?: unknown;
  readonly direction?: unknown;
  readonly amount?: unknown;
  readonly value?: unknown;
  readonly num?: unknown;
  readonly denom?: unknown;
  readonly valueNum?: unknown;
  readonly valueDenom?: unknown;
  readonly debit?: unknown;
  readonly credit?: unknown;
  readonly memo?: unknown;
}

export interface ServiceJournalInput {
  readonly companyId?: unknown;
  readonly bookId?: unknown;
  readonly verticalId?: unknown;
  readonly sourceEventId?: unknown;
  readonly idempotencyKey?: unknown;
  readonly entryDate?: unknown;
  readonly currency?: unknown;
  readonly description?: unknown;
  readonly splits?: unknown;
}

const VERTICAL_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function argsError(message: string): never {
  throw new TypeError(`E_CLI_ARGS: ${message}`);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareBigInt(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : left === right ? 0 : 0;
}

function requiredTrimmed(value: unknown, label: string, max = 256): string {
  if (typeof value !== "string") argsError(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) argsError(`${label} is required`);
  if (trimmed.length > max) argsError(`${label} exceeds ${max} characters`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) argsError(`${label} contains control characters`);
  return trimmed;
}

function optionalTrimmed(value: unknown, label: string, max = 1000): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") argsError(`${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) argsError(`${label} exceeds ${max} characters`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) argsError(`${label} contains control characters`);
  return trimmed;
}

function normalizeEntryDate(value: unknown): string {
  const text = requiredTrimmed(value, "entryDate", 32);
  if (!ISO_DATE_RE.test(text)) argsError("entryDate must be an ISO YYYY-MM-DD date");
  const parsed = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    argsError("entryDate must be a valid calendar date");
  }
  return text;
}

function normalizeCurrency(value: unknown): string {
  const text = requiredTrimmed(value, "currency", 32).toUpperCase();
  if (!/^[A-Z0-9._-]{1,32}$/.test(text)) argsError("currency must be a mnemonic such as USD");
  return text;
}

function parsePositiveAmount(raw: unknown, label: string): { readonly num: string; readonly denom: string } {
  let parsed;
  try {
    parsed = parseRational(raw, label);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("E_NUMERIC_OVERFLOW")) throw error;
    argsError(message.replace(/^E_CLI_ARGS:\s*/, ""));
  }
  const normalized = normalizeRational(parsed);
  if (normalized.num <= 0n) argsError(`${label} must be a positive rational amount`);
  return { num: normalized.num.toString(), denom: normalized.denom.toString() };
}

function splitAmountSource(split: ServiceJournalSplitInput): unknown {
  if (split.amount !== undefined) return split.amount;
  if (split.value !== undefined) return split.value;
  if (split.valueNum !== undefined || split.valueDenom !== undefined) {
    return {
      num: split.valueNum ?? 0,
      denom: split.valueDenom ?? 1,
    };
  }
  if (split.num !== undefined || split.denom !== undefined) {
    return {
      num: split.num ?? 0,
      denom: split.denom ?? 1,
    };
  }
  if (split.debit !== undefined && split.credit !== undefined) {
    argsError("split cannot set both debit and credit");
  }
  if (split.credit !== undefined && split.credit !== null && split.credit !== "") return split.credit;
  if (split.debit !== undefined && split.debit !== null && split.debit !== "") return split.debit;
  argsError("split amount is required");
}

function normalizeSplit(raw: unknown, index: number): CanonicalServiceJournalSplit {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    argsError(`splits[${index}] must be an object`);
  }
  const split = raw as ServiceJournalSplitInput;
  const accountCode = requiredTrimmed(split.accountCode ?? split.account, `splits[${index}].accountCode`, 128);
  let direction = split.direction;
  if (direction === undefined || direction === null) {
    if (split.credit !== undefined && split.credit !== null && split.credit !== "") direction = "credit";
    else if (split.debit !== undefined && split.debit !== null && split.debit !== "") direction = "debit";
  }
  if (direction !== "debit" && direction !== "credit") {
    argsError(`splits[${index}].direction must be debit or credit`);
  }
  if (direction === "debit" && split.credit !== undefined && split.credit !== null && split.credit !== "") {
    argsError(`splits[${index}] direction debit cannot carry a credit amount`);
  }
  if (direction === "credit" && split.debit !== undefined && split.debit !== null && split.debit !== "") {
    argsError(`splits[${index}] direction credit cannot carry a debit amount`);
  }
  const amountSource = splitAmountSource(split);
  const amount = parsePositiveAmount(amountSource, `splits[${index}].amount`);
  const memo = optionalTrimmed(split.memo, `splits[${index}].memo`, 500);
  return Object.freeze({
    accountCode,
    denom: amount.denom,
    direction,
    memo,
    num: amount.num,
  });
}

function compareSplits(left: CanonicalServiceJournalSplit, right: CanonicalServiceJournalSplit): number {
  return (
    compareText(left.accountCode, right.accountCode) ||
    compareText(left.direction, right.direction) ||
    compareBigInt(BigInt(left.num), BigInt(right.num)) ||
    compareBigInt(BigInt(left.denom), BigInt(right.denom)) ||
    compareText(left.memo, right.memo)
  );
}

const canonicalValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareText)) {
      const child = record[key];
      if (child !== undefined) out[key] = canonicalValue(child);
    }
    return out;
  }
  return value;
};

export function canonicalServiceJournalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

export function canonicalServiceJournalPayload(input: ServiceJournalInput | unknown): CanonicalServiceJournalPayload {
  if (!input || typeof input !== "object" || Array.isArray(input)) argsError("journal payload must be an object");
  const raw = input as ServiceJournalInput;
  const companyId = requiredTrimmed(raw.companyId, "companyId", 128);
  const bookId = requiredTrimmed(raw.bookId, "bookId", 128);
  const verticalId = requiredTrimmed(raw.verticalId, "verticalId", 32);
  if (!VERTICAL_ID_RE.test(verticalId)) argsError("verticalId is not a valid vertical identifier");
  const sourceEventId = requiredTrimmed(raw.sourceEventId, "sourceEventId", 200);
  const entryDate = normalizeEntryDate(raw.entryDate);
  const currency = normalizeCurrency(raw.currency);
  const description = optionalTrimmed(raw.description, "description", 1000);
  if (!Array.isArray(raw.splits) || raw.splits.length === 0) {
    argsError("splits must be a non-empty array");
  }
  if (raw.splits.length > 256) argsError("splits exceeds the 256-line limit");
  const splits = raw.splits
    .map((split, index) => normalizeSplit(split, index))
    .sort(compareSplits);
  return Object.freeze({
    bookId,
    companyId,
    currency,
    description,
    entryDate,
    sourceEventId,
    splits: Object.freeze(splits),
    verticalId,
  });
}

export function computeServiceJournalPayloadSha256(input: ServiceJournalInput | unknown): string {
  const canonical = canonicalServiceJournalPayload(input);
  return createHash("sha256")
    .update(canonicalServiceJournalJson(canonical), "utf8")
    .digest("hex");
}

export function isValidServiceVerticalId(value: unknown): value is string {
  return typeof value === "string" && VERTICAL_ID_RE.test(value);
}
