// SPDX-License-Identifier: MIT
// Build-time feature flag reader and generator for optional enterprise modules.
// Reads repo-root .env.local without overriding explicit process.env values and
// writes deterministic, gitignored registry modules for host-node and the UI.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSync } from "esbuild";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..");

export const FLAG_ENV_KEYS = Object.freeze({
  inventory: "SURE_ACCOUNTING_INVENTORY",
  payroll: "SURE_ACCOUNTING_PAYROLL",
  projects: "SURE_ACCOUNTING_PROJECTS",
  enterpriseDemo: "SURE_ACCOUNTING_ENTERPRISE_DEMO",
});

export const VERTICAL_ENV_KEYS = Object.freeze({
  verticals: "SURE_ACCOUNTING_VERTICALS",
  demos: "SURE_ACCOUNTING_VERTICAL_DEMOS",
  roots: "SURE_ACCOUNTING_VERTICAL_ROOTS",
});

const VERTICAL_PACKAGE_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

export const OPTIONAL_WORKSPACES = Object.freeze({
  inventory: {
    name: "@shing.wong/sure-accounting-inventory",
    dir: "packages/inventory",
    module: "inventory",
  },
  payroll: {
    name: "@shing.wong/sure-accounting-payroll",
    dir: "packages/payroll",
    module: "payroll",
  },
  projects: {
    name: "@shing.wong/sure-accounting-projects",
    dir: "packages/projects",
    module: "projects",
  },
});

export function parseEnvFile(text) {
  const values = {};
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function truthy(value) {
  if (value === undefined || value === null) return false;
  const normalized = String(value).trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function resolveBuildFlags(options = {}) {
  const env = options.env ?? process.env;
  const root = options.root ?? REPO_ROOT;
  const envLocalPath = options.envLocalPath ?? resolve(root, ".env.local");
  const fileValues = options.envLocalText !== undefined
    ? parseEnvFile(options.envLocalText)
    : existsSync(envLocalPath)
      ? parseEnvFile(readFileSync(envLocalPath, "utf8"))
      : {};
  const pick = (key) => {
    if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) return env[key];
    return fileValues[key];
  };
  const enterpriseDemo = truthy(pick(FLAG_ENV_KEYS.enterpriseDemo));
  const flags = {
    inventory: enterpriseDemo || truthy(pick(FLAG_ENV_KEYS.inventory)),
    payroll: enterpriseDemo || truthy(pick(FLAG_ENV_KEYS.payroll)),
    projects: enterpriseDemo || truthy(pick(FLAG_ENV_KEYS.projects)),
    enterpriseDemo,
  };
  // Non-enumerable so existing tools and tests that JSON/deep-equal the
  // optional module flags remain unchanged.
  Object.defineProperty(flags, "verticalConfig", {
    enumerable: false,
    configurable: false,
    writable: false,
    value: resolveVerticalBuildConfig({ ...options, pick }),
  });
  return flags;
}

function splitList(value) {
  return String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function assertContainedInTrustedRoots(resolvedPath, trustedRoots, specifier) {
  let real;
  try {
    real = realpathSync(resolvedPath);
  } catch {
    throw new Error(`E_VERTICAL_UNTRUSTED_PATH: path does not exist for ${specifier}`);
  }
  const contained = trustedRoots.some((trusted) => {
    const rootPath = trusted.endsWith(sep) ? trusted : trusted + sep;
    return real === trusted || real.startsWith(rootPath);
  });
  if (!contained) {
    throw new Error(`E_VERTICAL_UNTRUSTED_PATH: ${specifier} resolves outside trusted vertical roots`);
  }
  return real;
}

function resolveVerticalBuildConfig(options = {}) {
  const root = options.root ?? REPO_ROOT;
  let pick = options.pick;
  if (!pick) {
    const env = options.env ?? process.env;
    const envLocalPath = options.envLocalPath ?? resolve(root, ".env.local");
    const fileValues =
      options.envLocalText !== undefined
        ? parseEnvFile(options.envLocalText)
        : existsSync(envLocalPath)
          ? parseEnvFile(readFileSync(envLocalPath, "utf8"))
          : {};
    pick = (key) => {
      if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) return env[key];
      return fileValues[key];
    };
  }
  const specs = splitList(pick(VERTICAL_ENV_KEYS.verticals));
  const demoSpecs = splitList(pick(VERTICAL_ENV_KEYS.demos));
  const rootText = String(pick(VERTICAL_ENV_KEYS.roots) ?? "").trim();
  const trustedRoots = (rootText ? rootText.split(":") : [resolve(root, "..")])
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const resolved = isAbsolute(entry) ? resolve(entry) : resolve(root, entry);
      try {
        return realpathSync(resolved);
      } catch {
        return resolved;
      }
    });
  if (specs.length === 0) {
    if (demoSpecs.length > 0) {
      throw new Error("SURE_ACCOUNTING_VERTICAL_DEMOS requires SURE_ACCOUNTING_VERTICALS");
    }
    return Object.freeze({ verticals: Object.freeze([]), demoSpecs: Object.freeze([]), trustedRoots: Object.freeze(trustedRoots) });
  }
  const verticals = specs.map((specifier) => {
    const looksLikePath =
      specifier.startsWith(".") ||
      isAbsolute(specifier) ||
      specifier.startsWith("/") ||
      existsSync(resolve(root, specifier));
    if (!looksLikePath) {
      if (!VERTICAL_PACKAGE_RE.test(specifier)) {
        throw new Error(`E_VERTICAL_UNTRUSTED_PATH: invalid vertical package specifier "${specifier}"`);
      }
      const pkgDir = resolve(root, "node_modules", specifier);
      const pkgPath = join(pkgDir, "package.json");
      if (!existsSync(pkgPath)) {
        throw new Error(
          `vertical package "${specifier}" is not installed; provision it outside package.json/package-lock.json before a Flag-ON build`,
        );
      }
      const nodeModulesRoot = resolve(root, "node_modules");
      const trimmedPkgPath = assertContainedInTrustedRoots(pkgPath, [nodeModulesRoot], specifier);
      assertContainedInTrustedRoots(pkgPath, trustedRoots, specifier);
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const pkgRoot = assertContainedInTrustedRoots(dirname(trimmedPkgPath), [nodeModulesRoot], specifier);
      const exportTarget = (value) =>
        typeof value === "string"
          ? value
          : value && typeof value === "object" && !Array.isArray(value)
            ? value.import ?? value.default ?? value.types ?? undefined
            : undefined;
      const pkgExports =
        pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports)
          ? pkg.exports
          : undefined;
      const pkgExportPath =
        exportTarget(pkgExports?.["./plugin"]) ??
        (typeof pkg.exports === "string" ? pkg.exports : exportTarget(pkgExports?.["."]));
      const pkgEntryCandidates = [
        pkgExportPath ? resolve(pkgRoot, pkgExportPath) : null,
        pkg.module ? resolve(pkgRoot, pkg.module) : null,
        pkg.main ? resolve(pkgRoot, pkg.main) : null,
        join(pkgRoot, "index.js"),
        join(pkgRoot, "index.mjs"),
        join(pkgRoot, "index.ts"),
      ].filter(Boolean);
      const pkgEntry = pkgEntryCandidates.find((item) => existsSync(item));
      if (pkgEntry) {
        assertContainedInTrustedRoots(pkgEntry, [nodeModulesRoot], specifier);
        assertContainedInTrustedRoots(pkgEntry, [pkgRoot], specifier);
        assertContainedInTrustedRoots(pkgEntry, trustedRoots, specifier);
      }
      return Object.freeze({
        specifier,
        kind: "package",
        rootDir: pkgRoot,
        packageName: String(pkg.name ?? specifier),
        version: String(pkg.version ?? "0.0.0"),
        licenseFallback: String(pkg.license ?? "UNLICENSED"),
        sourceUrlFallback: typeof pkg.homepage === "string" ? pkg.homepage.replace(/^git\+/, "").replace(/#.*$/, "") : undefined,
      });
    }
    const candidate = isAbsolute(specifier) ? resolve(specifier) : resolve(root, specifier);
    const realPath = assertContainedInTrustedRoots(candidate, trustedRoots, specifier);
    const rootDir = statSync(realPath).isDirectory() ? realPath : dirname(realPath);
    let entryPath = realPath;
    let pkg = {};
    if (statSync(realPath).isDirectory()) {
      const pkgPath = join(realPath, "package.json");
      if (existsSync(pkgPath)) pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const exp = pkg.exports?.["./plugin"];
      const expPath =
        typeof exp === "string"
          ? exp
          : exp && typeof exp === "object"
            ? exp.import ?? exp.default ?? exp.types ?? undefined
            : undefined;
      const candidates = [
        expPath ? resolve(realPath, expPath) : null,
        pkg.module ? resolve(realPath, pkg.module) : null,
        pkg.main ? resolve(realPath, pkg.main) : null,
        join(realPath, "index.ts"),
        join(realPath, "index.js"),
        join(realPath, "index.mjs"),
      ].filter(Boolean);
      const found = candidates.find((item) => existsSync(item));
      if (!found) throw new Error(`E_VERTICAL_UNTRUSTED_PATH: no vertical entry module found in ${specifier}`);
      entryPath = assertContainedInTrustedRoots(found, trustedRoots, specifier);
    }
    const relativeToRoot = relative(root, entryPath).replaceAll("\\", "/");
    return Object.freeze({
      specifier,
      kind: "local",
      entryPath,
      rootDir,
      relativeToRoot,
      packageName: String(pkg.name ?? `local-vertical-${relativeToRoot.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`),
      version: String(pkg.version ?? "0.0.0"),
      licenseFallback: String(pkg.license ?? "UNLICENSED"),
      sourceUrlFallback: typeof pkg.homepage === "string" ? pkg.homepage : undefined,
    });
  });
  return Object.freeze({
    verticals: Object.freeze(verticals),
    demoSpecs: Object.freeze(demoSpecs),
    trustedRoots: Object.freeze(trustedRoots),
  });
}

export function resolveVerticalBuildConfigForTests(options = {}) {
  return resolveVerticalBuildConfig(options);
}

function resolveModelValidatorHref(root) {
  const pluginDist = resolve(root, "packages/model/dist/plugin.js");
  if (existsSync(pluginDist)) return pathToFileURL(pluginDist).href;
  const pluginSource = resolve(root, "packages/model/src/plugin.ts");
  if (!existsSync(pluginSource)) return null;
  const bundled = buildSync({
    entryPoints: [pluginSource],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "silent",
  });
  const text = bundled.outputFiles?.[0]?.text;
  if (!text) return null;
  return `data:text/javascript;base64,${Buffer.from(text, "utf8").toString("base64")}`;
}

function readVerticalManifestMetadata(vertical, root) {
  const entrySpecifier =
    vertical.kind === "local" ? pathToFileURL(vertical.entryPath).href : vertical.specifier;
  const validatorHref = resolveModelValidatorHref(root);
  const validatorImport = validatorHref
    ? `const { validateVerticalManifest, assertHostCompatibility } = await import(${JSON.stringify(
        validatorHref,
      )});`
    : "const validateVerticalManifest = (m) => m; const assertHostCompatibility = (m) => m;";
  const code = `
    ${validatorImport}
    const mod = await import(process.argv[1]);
    const raw = mod.default ?? mod.manifest ?? mod;
    const m = assertHostCompatibility(validateVerticalManifest(raw));
    const safe = {};
    for (const k of ["id","packageName","version","commitSha","license","sourceUrl"]) {
      if (typeof m?.[k] === "string") safe[k] = m[k];
    }
    safe.tablePrefix = m.tablePrefix;
    safe.schemaVersion = m.schemaVersion;
    safe.apiPrefix = m.routes?.apiPrefix;
    safe.publicPrefix = m.routes?.publicPrefix ?? null;
    safe.roles = (m.rbac?.roles ?? []).map((r) => r.id);
    safe.actions = m.rbac?.actions ?? [];
    safe.reportTypes = (m.reports ?? []).map((r) => r.type);
    safe.demoReservedIds = m.demoContributor?.reservedCompanyIds ?? [];
    safe.uiEntry = typeof m.uiEntry === "string" ? m.uiEntry : null;
    process.stdout.write(JSON.stringify(safe));
  `;
  let raw = "";
  try {
    raw = execFileSync(process.execPath, ["--input-type=module", "-e", code, entrySpecifier], {
      encoding: "utf8",
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr ?? "") : "";
    throw new Error(
      `failed to load vertical manifest "${vertical.specifier}": ${error instanceof Error ? error.message : String(error)} ${stderr}`.trim(),
    );
  }
  const parsed = JSON.parse(raw);
  const id = String(parsed.id ?? "");
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(id)) {
    throw new Error(`E_VERTICAL_MANIFEST: vertical "${vertical.specifier}" has invalid or missing id`);
  }
  const sourceUrl = String(parsed.sourceUrl ?? vertical.sourceUrlFallback ?? "https://example.invalid/vertical");
  return Object.freeze({
    id,
    packageName: String(parsed.packageName ?? vertical.packageName),
    version: String(parsed.version ?? vertical.version),
    ...(parsed.commitSha ? { commitSha: String(parsed.commitSha) } : {}),
    license: String(parsed.license ?? vertical.licenseFallback),
    sourceUrl,
    tablePrefix: String(parsed.tablePrefix ?? ""),
    schemaVersion: Number(parsed.schemaVersion ?? 1),
    apiPrefix: String(parsed.apiPrefix ?? ""),
    publicPrefix: parsed.publicPrefix === null ? null : String(parsed.publicPrefix ?? ""),
    roles: Array.isArray(parsed.roles) ? parsed.roles.map(String) : [],
    actions: Array.isArray(parsed.actions) ? parsed.actions.map(String) : [],
    reportTypes: Array.isArray(parsed.reportTypes) ? parsed.reportTypes.map(String) : [],
    demoReservedIds: Array.isArray(parsed.demoReservedIds)
      ? parsed.demoReservedIds.map(String)
      : [],
    uiEntry: typeof parsed.uiEntry === "string" ? parsed.uiEntry : null,
    specifier: vertical.specifier,
    rootDir: vertical.rootDir,
    entrySpecifier,
    kind: vertical.kind,
    entryPath: vertical.kind === "local" ? vertical.entryPath : undefined,
  });
}

function prepareVerticals(config, root) {
  const entries = [];
  const seen = {
    id: new Set(),
    tablePrefix: new Set(),
    apiPrefix: new Set(),
    publicPrefix: new Set(),
    role: new Set(),
    action: new Set(),
    report: new Set(),
    demoReserved: new Set(),
  };
  const assertUnique = (kind, value) => {
    if (!value) return;
    if (seen[kind].has(value)) {
      throw new Error(`E_VERTICAL_MANIFEST: duplicate ${kind} "${value}" across registered verticals`);
    }
    seen[kind].add(value);
  };
  for (const vertical of config.verticals ?? []) {
    const meta = readVerticalManifestMetadata(vertical, root);
    assertUnique("id", meta.id);
    assertUnique("tablePrefix", meta.tablePrefix);
    assertUnique("apiPrefix", meta.apiPrefix);
    if (meta.publicPrefix) assertUnique("publicPrefix", meta.publicPrefix);
    for (const role of meta.roles) assertUnique("role", role);
    for (const action of meta.actions) assertUnique("action", action);
    for (const report of meta.reportTypes) assertUnique("report", report);
    for (const demoId of meta.demoReservedIds) assertUnique("demoReserved", demoId);
    const demoEnabled = config.demoSpecs.includes("*") || config.demoSpecs.includes(meta.id);
    entries.push({ ...meta, demoEnabled });
  }
  const unknownDemo = config.demoSpecs.filter((id) => id !== "*" && !entries.some((entry) => entry.id === id));
  if (unknownDemo.length > 0) {
    throw new Error(`E_VERTICAL_MANIFEST: unknown demo vertical id(s): ${unknownDemo.join(", ")}`);
  }
  return entries;
}

function verticalSlug(id) {
  // JS identifiers (generated import bindings) cannot contain hyphens; map
  // every non-identifier character to "_" so hyphenated vertical IDs bundle.
  return id.replace(/[^a-zA-Z0-9_]/g, "_");
}

function copiedVerticalSource(entryPath, headerNote = "") {
  let result;
  try {
    result = buildSync({
      entryPoints: [entryPath],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      target: "node22",
      external: ["@shing.wong/sure-accounting-*"],
      logLevel: "silent",
    });
  } catch (error) {
    throw new Error(
      `failed to bundle local vertical ${entryPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const output = result.outputFiles?.[0]?.text;
  if (!output) throw new Error(`failed to bundle local vertical ${entryPath}: empty output`);
  const prefix = `// @ts-nocheck\n// SPDX-License-Identifier: MIT\n// Bundled trusted external vertical entry.\n${headerNote}`;
  return `${prefix}${output}`;
}

export function bundleVerticalSourceForTests(entryPath, headerNote = "") {
  return copiedVerticalSource(entryPath, headerNote);
}

function bundledVerticalUiSource(entryPath, headerNote = "") {
  let result;
  try {
    result = buildSync({
      entryPoints: [entryPath],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      external: ["@shing.wong/sure-ui", "@shing.wong/sure-factor", "@shing.wong/sure-store"],
      logLevel: "silent",
    });
  } catch (error) {
    throw new Error(
      `failed to bundle local vertical UI ${entryPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const output = result.outputFiles?.[0]?.text;
  if (!output) throw new Error(`failed to bundle local vertical UI ${entryPath}: empty output`);
  const prefix = `// @ts-nocheck\n// SPDX-License-Identifier: MIT\n// Bundled trusted external vertical UI module.\n${headerNote}`;
  return `${prefix}${output}`;
}

function resolveVerticalUiEntry(entry, trustedRoots) {
  const rootDir = entry.rootDir ?? (entry.entryPath ? dirname(entry.entryPath) : undefined);
  if (!rootDir) return null;
  let candidate = null;
  if (typeof entry.uiEntry === "string" && entry.uiEntry.trim().length > 0) {
    candidate = resolve(rootDir, entry.uiEntry);
  } else {
    const pkgPath = join(rootDir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const exp = pkg.exports?.["./ui"];
        const target =
          typeof exp === "string"
            ? exp
            : exp && typeof exp === "object" && !Array.isArray(exp)
              ? exp.import ?? exp.default ?? exp.types ?? undefined
              : undefined;
        if (typeof target === "string" && target.trim().length > 0) candidate = resolve(rootDir, target);
      } catch {
        candidate = null;
      }
    }
  }
  if (!candidate) return null;
  if (!existsSync(candidate)) {
    throw new Error(`E_VERTICAL_UNTRUSTED_PATH: vertical UI entry does not exist for ${entry.specifier}`);
  }
  return assertContainedInTrustedRoots(candidate, trustedRoots, entry.specifier);
}

function verticalRegistrySource(entries, copies) {
  const lines = [];
  lines.push("// SPDX-License-Identifier: MIT");
  lines.push("// GENERATED by scripts/build-flags.mjs --write-generated. Do not hand-edit.");
  lines.push('import type { SureVerticalManifest } from "@shing.wong/sure-accounting-model/plugin";');
  lines.push("");
  lines.push("export interface VerticalBuildMetadata {");
  lines.push("  readonly id: string;");
  lines.push("  readonly packageName: string;");
  lines.push("  readonly version: string;");
  lines.push("  readonly commitSha?: string;");
  lines.push("  readonly license: string;");
  lines.push("  readonly sourceUrl: string;");
  lines.push("  readonly demoEnabled: boolean;");
  lines.push("}");
  lines.push("");
  lines.push(`export const REGISTERED_VERTICAL_IDS = Object.freeze(${JSON.stringify(entries.map((entry) => entry.id))}) as readonly string[];`);
  lines.push(`export const VERTICAL_DEMO_ENABLED_IDS = Object.freeze(${JSON.stringify(entries.filter((entry) => entry.demoEnabled).map((entry) => entry.id))}) as readonly string[];`);
  const metadata = entries.map((entry) => ({
    id: entry.id,
    packageName: entry.packageName,
    version: entry.version,
    ...(entry.commitSha ? { commitSha: entry.commitSha } : {}),
    license: entry.license,
    sourceUrl: entry.sourceUrl,
    demoEnabled: entry.demoEnabled,
  }));
  lines.push(`export const VERTICAL_BUILD_METADATA: readonly VerticalBuildMetadata[] = Object.freeze(${JSON.stringify(metadata)}) as readonly VerticalBuildMetadata[];`);
  lines.push("");
  lines.push("export async function loadRegisteredVerticals(): Promise<readonly SureVerticalManifest[]> {");
  if (entries.length === 0) {
    lines.push("  return [];");
  } else {
    lines.push("  const manifests: SureVerticalManifest[] = [];");
    for (const entry of entries) {
      const importSpecifier = copies.has(entry.id)
        ? `./vertical-modules/${copies.get(entry.id)}.js`
        : entry.entrySpecifier;
      lines.push(`  {`);
      lines.push(`    const mod = (await import(${JSON.stringify(importSpecifier)})) as Record<string, unknown>;`);
      lines.push(`    manifests.push(((mod.default ?? mod.manifest ?? mod) as unknown as SureVerticalManifest));`);
      lines.push(`  }`);
    }
    lines.push("  return manifests;");
  }
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

function verticalUiRegistrySource(entries, uiCopies) {
  const lines = [];
  lines.push("// SPDX-License-Identifier: MIT");
  lines.push("// GENERATED by scripts/build-flags.mjs --write-generated. Do not hand-edit.");
  for (const entry of entries) {
    if (!uiCopies.has(entry.id)) continue;
    lines.push(`import * as vertical_ui_${verticalSlug(entry.id)} from "./vertical-modules/${verticalSlug(entry.id)}.ts";`);
  }
  lines.push("");
  lines.push("export interface VerticalLicenseMetadata {");
  lines.push("  readonly id: string;");
  lines.push("  readonly packageName: string;");
  lines.push("  readonly version: string;");
  lines.push("  readonly commitSha?: string;");
  lines.push("  readonly license: string;");
  lines.push("  readonly sourceUrl: string;");
  lines.push("}");
  lines.push("");
  lines.push(`export const REGISTERED_VERTICAL_IDS = Object.freeze(${JSON.stringify(entries.map((entry) => entry.id))}) as readonly string[];`);
  const licenses = entries.map((entry) => ({
    id: entry.id,
    packageName: entry.packageName,
    version: entry.version,
    ...(entry.commitSha ? { commitSha: entry.commitSha } : {}),
    license: entry.license,
    sourceUrl: entry.sourceUrl,
  }));
  lines.push(`export const VERTICAL_LICENSES: readonly VerticalLicenseMetadata[] = Object.freeze(${JSON.stringify(licenses)}) as readonly VerticalLicenseMetadata[];`);
  lines.push(`export const VERTICAL_UI_COMPILED = ${entries.length > 0 ? "true" : "false"};`);
  const mapEntries = entries
    .filter((entry) => uiCopies.has(entry.id))
    .map((entry) => `${JSON.stringify(entry.id)}: vertical_ui_${verticalSlug(entry.id)}`)
    .join(", ");
  lines.push(`const VERTICAL_UI_MODULES: Readonly<Record<string, unknown>> = Object.freeze({ ${mapEntries} });`);
  lines.push("");
  lines.push("export function getVerticalUiModule(id: string): unknown | null {");
  lines.push("  return Object.prototype.hasOwnProperty.call(VERTICAL_UI_MODULES, id) ? VERTICAL_UI_MODULES[id] ?? null : null;");
  lines.push("}");
  lines.push("");
  lines.push("export async function loadVerticalUiModule(id: string): Promise<unknown | null> {");
  lines.push("  return getVerticalUiModule(id);");
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}
function hostRegistrySource(flags) {
  const enabledModules = ["inventory", "payroll", "projects"].filter((name) => flags[name]);
  const loaderNames = { inventory: "loadInventoryPackage", payroll: "loadPayrollPackage", projects: "loadProjectsPackage" };
  const lines = [];
  lines.push("// SPDX-License-Identifier: MIT");
  lines.push("// GENERATED by scripts/build-flags.mjs --write-generated. Do not hand-edit.");
  lines.push('import type { TableSpec } from "@shing.wong/sure-accounting-model";');
  lines.push("");
  lines.push("export interface CompanyOptionalModules {");
  lines.push("  readonly inventory: boolean;");
  lines.push("  readonly payroll: boolean;");
  lines.push("  readonly projects: boolean;");
  lines.push("  readonly selfEmployedTax: boolean;");
  lines.push("}");
  lines.push("");
  lines.push("export interface OptionalReportCatalogEntry {");
  lines.push("  readonly type: string;");
  lines.push("  readonly title: string;");
  lines.push("  readonly description: string;");
  lines.push("  readonly requiresWorm: boolean;");
  lines.push("  readonly formats: readonly string[];");
  lines.push("}");
  lines.push("");
  lines.push("export interface OptionalReportContext {");
  lines.push("  readonly companyId: string;");
  lines.push("  readonly bookId: string;");
  lines.push("  readonly effective: CompanyOptionalModules;");
  lines.push("  readonly reportType?: string;");
  lines.push("  readonly params?: Record<string, unknown>;");
  lines.push("  readonly format?: string;");
  lines.push("  readonly actorRoles?: readonly string[];");
  lines.push("  readonly driver?: unknown;");
  lines.push("  readonly store?: unknown;");
  lines.push("}");
  lines.push("");
  lines.push("export interface OptionalReportResult {");
  lines.push("  readonly format?: string;");
  lines.push("  readonly content?: string;");
  lines.push("  readonly contentType?: string;");
  lines.push("  readonly filename?: string;");
  lines.push("  readonly generatedAt?: string;");
  lines.push("  readonly sheetCount?: number;");
  lines.push("  readonly guards?: readonly string[];");
  lines.push("  readonly sha256?: string;");
  lines.push("  readonly jsonData?: unknown;");
  lines.push("  readonly data?: unknown;");
  lines.push("}");
  lines.push("");
  lines.push("export interface OptionalRouteContext {");
  lines.push("  readonly method: string;");
  lines.push("  readonly path: string;");
  lines.push("  readonly url: URL;");
  lines.push("  readonly scope: { readonly companyId: string; readonly bookId: string; readonly roles: readonly string[] };");
  lines.push("  readonly companyModules: CompanyOptionalModules;");
  lines.push("  readonly [key: string]: unknown;");
  lines.push("}");
  lines.push("");
  lines.push("export interface EnterpriseDemoStatus {");
  lines.push("  readonly isDemo: boolean;");
  lines.push("  readonly seeded: boolean;");
  lines.push("  readonly companyStatus: \"absent\" | \"conflict\" | \"demo\" | \"unseeded\";");
  lines.push("}");
  lines.push("");
  lines.push("export interface EnterpriseDemoCreateResult {");
  lines.push("  readonly created: boolean;");
  lines.push("  readonly existing: boolean;");
  lines.push("  readonly timings: unknown;");
  lines.push("  readonly status: EnterpriseDemoStatus;");
  lines.push("}");
  lines.push("");
  lines.push("export interface EnterpriseDemoRemoveResult {");
  lines.push("  readonly removed: boolean;");
  lines.push("  readonly removedCompanyIds: readonly string[];");
  lines.push("  readonly skippedProductionIds: readonly string[];");
  lines.push("  readonly deletedRows: number;");
  lines.push("  readonly deletedUsers: number;");
  lines.push("}");
  lines.push("");
  lines.push("export interface EnterpriseDemoSuite {");
  lines.push("  readonly reservedIds: readonly string[];");
  lines.push("  readonly LA_DEMO_COMPANY_IDS: readonly string[];");
  lines.push("  readonly laDemoSuiteStatus: (driver: unknown) => Promise<EnterpriseDemoStatus>;");
  lines.push("  readonly createLaDemoSuite: (driver: unknown, store?: unknown, options?: Record<string, unknown>) => Promise<EnterpriseDemoCreateResult>;");
  lines.push("  readonly resetLaDemoSuite: (driver: unknown, store?: unknown, options?: Record<string, unknown>) => Promise<EnterpriseDemoCreateResult>;");
  lines.push("  readonly removeLaDemoSuite: (driver: unknown, store?: unknown, options?: Record<string, unknown>) => Promise<EnterpriseDemoRemoveResult>;");
  lines.push("  readonly [key: string]: unknown;");
  lines.push("}");
  lines.push("");
  lines.push("export interface OptionalPackageModule {");
  lines.push("  readonly OPTIONAL_SCHEMA_VERSION?: number;");
  lines.push("  readonly OPTIONAL_MODULE_NAME?: string;");
  lines.push("  readonly getTableSpecs?: () => readonly TableSpec[] | Promise<readonly TableSpec[]>;");
  lines.push("  readonly getReportCatalog?: (effective?: CompanyOptionalModules) => readonly OptionalReportCatalogEntry[] | Promise<readonly OptionalReportCatalogEntry[]>;");
  lines.push("  readonly renderOptionalReport?: (type: string, params: Record<string, unknown>, context: OptionalReportContext) => Promise<OptionalReportResult | null> | OptionalReportResult | null;");
  lines.push("  readonly handleOptionalApiRoute?: (context: OptionalRouteContext) => Promise<boolean> | boolean;");
  lines.push("  readonly getPortfolioSummary?: (input: { readonly driver: unknown; readonly companyId: string; readonly bookId: string; readonly effective: CompanyOptionalModules }) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;");
  lines.push("}");
  lines.push("");
  lines.push(`export const INVENTORY_BUILD_ENABLED = ${flags.inventory ? "true" : "false"};`);
  lines.push(`export const PAYROLL_BUILD_ENABLED = ${flags.payroll ? "true" : "false"};`);
  lines.push(`export const PROJECTS_BUILD_ENABLED = ${flags.projects ? "true" : "false"};`);
  lines.push(`export const ENTERPRISE_DEMO_BUILD_ENABLED = ${flags.enterpriseDemo ? "true" : "false"};`);
  lines.push("export const BUILD_FLAGS = Object.freeze({");
  lines.push(`  inventory: ${flags.inventory ? "true" : "false"},`);
  lines.push(`  payroll: ${flags.payroll ? "true" : "false"},`);
  lines.push(`  projects: ${flags.projects ? "true" : "false"},`);
  lines.push(`  enterpriseDemo: ${flags.enterpriseDemo ? "true" : "false"},`);
  lines.push("}) as Readonly<{ inventory: boolean; payroll: boolean; projects: boolean; enterpriseDemo: boolean }>;");
  lines.push(`export const OPTIONAL_MODULE_NAMES: readonly ("inventory" | "payroll" | "projects")[] = ${JSON.stringify(enabledModules)};`);
  lines.push(`export const OPTIONAL_MODULE_SCHEMA_VERSIONS: Readonly<Record<string, number>> = Object.freeze(${JSON.stringify(
    Object.fromEntries(enabledModules.map((name) => [name, 1])),
  )});`);
  const compiledReportIds = [
    ...(flags.inventory ? ["inventory-valuation", "inventory-reorder", "inventory-serials"] : []),
    ...(flags.projects ? ["project-profitability", "commission-statement"] : []),
    ...(flags.payroll ? ["payroll-tax-summary", "self-employed-tax"] : []),
  ];
  lines.push(`export const OPTIONAL_REPORT_IDS: readonly string[] = ${JSON.stringify(compiledReportIds)};`);
  lines.push("");
  lines.push("export function isOptionalReportEnabled(reportType: string, effective: CompanyOptionalModules): boolean {");
  if (flags.inventory) {
    lines.push('  if (reportType === "inventory-valuation" || reportType === "inventory-reorder" || reportType === "inventory-serials") return effective.inventory === true;');
  }
  if (flags.projects) {
    lines.push('  if (reportType === "project-profitability" || reportType === "commission-statement") return effective.projects === true;');
  }
  if (flags.payroll) {
    lines.push('  if (reportType === "payroll-tax-summary") return effective.payroll === true;');
    lines.push('  if (reportType === "self-employed-tax") return effective.selfEmployedTax === true || effective.payroll === true;');
  }
  if (!flags.inventory && !flags.projects && !flags.payroll) {
    lines.push("  void reportType;");
    lines.push("  void effective;");
  }
  lines.push("  return false;");
  lines.push("}");
  lines.push("");
  for (const name of ["inventory", "payroll", "projects"]) {
    const fn = loaderNames[name];
    if (flags[name]) {
      lines.push(`export async function ${fn}(): Promise<OptionalPackageModule | null> {`);
      lines.push(`  return (await import(${JSON.stringify(OPTIONAL_WORKSPACES[name].name)})) as OptionalPackageModule;`);
      lines.push("}");
    } else {
      lines.push(`export async function ${fn}(): Promise<OptionalPackageModule | null> {`);
      lines.push("  return null;");
      lines.push("}");
    }
  }
  lines.push("");
  lines.push("async function loadOptionalPackages(modules?: readonly string[]): Promise<OptionalPackageModule[]> {");
  lines.push("  const packages: OptionalPackageModule[] = [];");
  for (const name of ["inventory", "payroll", "projects"]) {
    if (!flags[name]) continue;
    lines.push(`  if (!modules || modules.includes(${JSON.stringify(name)})) {`);
    lines.push(`    const loaded = await ${loaderNames[name]}();`);
    lines.push("    if (loaded) packages.push(loaded);");
    lines.push("  }");
  }
  lines.push("  return packages;");
  lines.push("}");
  lines.push("");
  lines.push("export async function getOptionalTableSpecs(modules?: readonly string[]): Promise<readonly TableSpec[]> {");
  lines.push("  const tables: TableSpec[] = [];");
  lines.push("  for (const pkg of await loadOptionalPackages(modules)) {");
  lines.push("    const loader = pkg.getTableSpecs;");
  lines.push("    if (typeof loader === \"function\") tables.push(...(await Promise.resolve(loader())));");
  lines.push("  }");
  lines.push("  return tables;");
  lines.push("}");
  lines.push("");
  lines.push("export async function getOptionalReportCatalog(effective: CompanyOptionalModules): Promise<readonly OptionalReportCatalogEntry[]> {");
  lines.push("  const entries: OptionalReportCatalogEntry[] = [];");
  lines.push("  if (effective.inventory) {");
  for (const name of ["inventory"]) {
    if (flags[name]) {
      lines.push(`    const pkg = await ${loaderNames[name]}();`);
      lines.push("    const loader = pkg?.getReportCatalog;");
      lines.push("    if (typeof loader === \"function\") entries.push(...(await Promise.resolve(loader(effective))));");
    }
  }
  lines.push("  }");
  lines.push("  if (effective.projects) {");
  for (const name of ["projects"]) {
    if (flags[name]) {
      lines.push(`    const pkg = await ${loaderNames[name]}();`);
      lines.push("    const loader = pkg?.getReportCatalog;");
      lines.push("    if (typeof loader === \"function\") entries.push(...(await Promise.resolve(loader(effective))));");
    }
  }
  lines.push("  }");
  lines.push("  if (effective.payroll || effective.selfEmployedTax) {");
  for (const name of ["payroll"]) {
    if (flags[name]) {
      lines.push(`    const pkg = await ${loaderNames[name]}();`);
      lines.push("    const loader = pkg?.getReportCatalog;");
      lines.push("    if (typeof loader === \"function\") entries.push(...(await Promise.resolve(loader(effective))));");
    }
  }
  lines.push("  }");
  lines.push("  return entries;");
  lines.push("}");
  lines.push("");
  lines.push("export async function renderOptionalReport(type: string, params: Record<string, unknown>, context: OptionalReportContext): Promise<OptionalReportResult | null> {");
  lines.push("  if (!OPTIONAL_REPORT_IDS.includes(type)) return null;");
  lines.push("  for (const pkg of await loadOptionalPackages()) {");
  lines.push("    const render = pkg.renderOptionalReport;");
  lines.push("    if (typeof render !== \"function\") continue;");
  lines.push("    const result = await Promise.resolve(render(type, params, context));");
  lines.push("    if (result) return result;");
  lines.push("  }");
  lines.push("  return null;");
  lines.push("}");
  lines.push("");
  lines.push("export async function handleOptionalApiRoute(context: OptionalRouteContext): Promise<boolean> {");
  lines.push("  for (const pkg of await loadOptionalPackages()) {");
  lines.push("    const handler = pkg.handleOptionalApiRoute;");
  lines.push("    if (typeof handler !== \"function\") continue;");
  lines.push("    if (await Promise.resolve(handler(context))) return true;");
  lines.push("  }");
  lines.push("  return false;");
  lines.push("}");
  lines.push("");
  lines.push("export async function loadEnterpriseDemoSuite(): Promise<EnterpriseDemoSuite | null> {");
  if (flags.enterpriseDemo) {
    lines.push('  return (await import("../demo-la-suite.js")) as unknown as EnterpriseDemoSuite;');
  } else {
    lines.push("  return null;");
  }
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

function uiRegistrySource(flags, root) {
  const anyOptional = flags.inventory || flags.payroll || flags.projects || flags.enterpriseDemo;
  const optionalIndex = resolve(root, "ui/src/optional/index.ts");
  const hasOptionalUi = anyOptional && existsSync(optionalIndex);
  const lines = [];
  lines.push("// SPDX-License-Identifier: MIT");
  lines.push("// GENERATED by scripts/build-flags.mjs --write-generated. Do not hand-edit.");
  if (hasOptionalUi) {
    lines.push('import {');
    lines.push('  optionalCanAccessScreen as optionalCanAccessScreenImpl,');
    lines.push('  optionalNavGroups as optionalNavGroupsImpl,');
    lines.push('  optionalQuickNewItems as optionalQuickNewItemsImpl,');
    lines.push('  optionalRenderDemoPanel as optionalRenderDemoPanelImpl,');
    lines.push('  optionalRenderSettingsPanel as optionalRenderSettingsPanelImpl,');
    lines.push('  optionalRenderTryDemoCard as optionalRenderTryDemoCardImpl,');
    lines.push('  optionalScreen as optionalScreenImpl,');
    lines.push('  optionalScreenTitle as optionalScreenTitleImpl,');
    lines.push('  optionalSettingsLabel as optionalSettingsLabelImpl,');
    lines.push('  registerOptionalUi as registerOptionalUiImpl,');
    lines.push('  OPTIONAL_SCREEN_IDS as OPTIONAL_SCREEN_IDS_IMPL,');
    lines.push('} from "../optional/index.ts";');
  }
  lines.push("");
  lines.push("export const OPTIONAL_UI_FLAGS = Object.freeze({");
  lines.push(`  inventory: ${flags.inventory ? "true" : "false"},`);
  lines.push(`  payroll: ${flags.payroll ? "true" : "false"},`);
  lines.push(`  projects: ${flags.projects ? "true" : "false"},`);
  lines.push(`  enterpriseDemo: ${flags.enterpriseDemo ? "true" : "false"},`);
  lines.push("}) as Readonly<{ inventory: boolean; payroll: boolean; projects: boolean; enterpriseDemo: boolean }>;");
  lines.push(`export const OPTIONAL_UI_COMPILED = ${hasOptionalUi ? "true" : "false"};`);
  lines.push("");
  if (hasOptionalUi) {
    lines.push("export function registerOptionalUi(context: unknown): void {");
    lines.push("  registerOptionalUiImpl(context);");
    lines.push("}");
    lines.push("");
    lines.push("export function optionalNavGroups(session: unknown): any[] { return optionalNavGroupsImpl(session as never); }");
    lines.push("export function optionalQuickNewItems(session: unknown): any[] { return optionalQuickNewItemsImpl(session as never); }");
    lines.push("export function optionalCanAccessScreen(session: unknown, name: string): boolean { return optionalCanAccessScreenImpl(session as never, name); }");
    lines.push("export function optionalScreen(name: string, ctx: unknown): any { return optionalScreenImpl(name, ctx as never); }");
    lines.push("export function optionalScreenTitle(name: string): string | null { return optionalScreenTitleImpl(name); }");
    lines.push("export function optionalSettingsLabel(id: string, fallback: string): string { return optionalSettingsLabelImpl(id, fallback); }");
    lines.push("export function optionalRenderSettingsPanel(id: string, ctx: unknown, host: unknown): boolean { return optionalRenderSettingsPanelImpl(id, ctx as never, host as never); }");
    lines.push("export function optionalRenderDemoPanel(ctx: unknown): any { return optionalRenderDemoPanelImpl(ctx as never); }");
    lines.push("export function optionalRenderTryDemoCard(ctx: unknown): any { return optionalRenderTryDemoCardImpl(ctx as never); }");
    lines.push("export const OPTIONAL_SCREEN_IDS: readonly string[] = OPTIONAL_SCREEN_IDS_IMPL.slice();");
  } else {
    lines.push("export function registerOptionalUi(_context: unknown): void {");
    lines.push("  // No compiled optional UI modules.");
    lines.push("}");
    lines.push("");
    lines.push("export function optionalNavGroups(_session: unknown): any[] { return []; }");
    lines.push("export function optionalQuickNewItems(_session: unknown): any[] { return []; }");
    lines.push("export function optionalCanAccessScreen(_session: unknown, _name: string): boolean { return false; }");
    lines.push("export function optionalScreen(_name: string, _ctx: unknown): any { return null; }");
    lines.push("export function optionalScreenTitle(_name: string): string | null { return null; }");
    lines.push("export function optionalSettingsLabel(_id: string, fallback: string): string { return fallback; }");
    lines.push("export function optionalRenderSettingsPanel(_id: string, _ctx: unknown, _host: unknown): boolean { return false; }");
    lines.push("export function optionalRenderDemoPanel(_ctx: unknown): any { return null; }");
    lines.push("export function optionalRenderTryDemoCard(_ctx: unknown): any { return null; }");
    lines.push("export const OPTIONAL_SCREEN_IDS: readonly string[] = [];");
  }
  lines.push("");
  return lines.join("\n");
}

export function generatedPaths(root = REPO_ROOT) {
  const hostGenerated = resolve(root, "packages/host-node/src/generated");
  return {
    hostRegistry: resolve(hostGenerated, "optional-registry.ts"),
    verticalRegistry: resolve(hostGenerated, "vertical-registry.ts"),
    verticalModulesDir: resolve(hostGenerated, "vertical-modules"),
    uiRegistry: resolve(root, "ui/src/generated/optional-ui.ts"),
    verticalUiRegistry: resolve(root, "ui/src/generated/vertical-ui.ts"),
    uiVerticalModulesDir: resolve(root, "ui/src/generated/vertical-modules"),
  };
}

export function writeGeneratedArtifacts(flags, root = REPO_ROOT) {
  const paths = generatedPaths(root);
  mkdirSync(dirname(paths.hostRegistry), { recursive: true });
  mkdirSync(dirname(paths.uiRegistry), { recursive: true });
  const verticalConfig =
    flags && typeof flags === "object" && "verticalConfig" in flags && flags.verticalConfig
      ? flags.verticalConfig
      : resolveVerticalBuildConfig({ root, env: {}, envLocalText: "" });
  const entries = prepareVerticals(verticalConfig, root);
  const trustedRoots = verticalConfig.trustedRoots ?? [];
  rmSync(paths.verticalModulesDir, { recursive: true, force: true });
  rmSync(paths.uiVerticalModulesDir, { recursive: true, force: true });
  const copies = new Map();
  const uiCopies = new Map();
  for (const entry of entries) {
    if (entry.kind !== "local") continue;
    const slug = verticalSlug(entry.id);
    const destDir = paths.verticalModulesDir;
    mkdirSync(destDir, { recursive: true });
    const dest = resolve(destDir, `${slug}.ts`);
    writeFileSync(
      dest,
      copiedVerticalSource(entry.entryPath, `// Copied from trusted external vertical ${entry.packageName}@${entry.version}.\n`),
      "utf8",
    );
    copies.set(entry.id, slug);
  }
  for (const entry of entries) {
    const uiEntry = resolveVerticalUiEntry(entry, trustedRoots);
    if (!uiEntry) continue;
    const slug = verticalSlug(entry.id);
    mkdirSync(paths.uiVerticalModulesDir, { recursive: true });
    const dest = resolve(paths.uiVerticalModulesDir, `${slug}.ts`);
    writeFileSync(
      dest,
      bundledVerticalUiSource(uiEntry, `// Copied from trusted external vertical UI ${entry.packageName}@${entry.version}.\n`),
      "utf8",
    );
    uiCopies.set(entry.id, slug);
  }
  writeFileSync(paths.hostRegistry, hostRegistrySource(flags), "utf8");
  writeFileSync(paths.uiRegistry, uiRegistrySource(flags, root), "utf8");
  writeFileSync(paths.verticalRegistry, verticalRegistrySource(entries, copies), "utf8");
  writeFileSync(paths.verticalUiRegistry, verticalUiRegistrySource(entries, uiCopies), "utf8");
  return paths;
}

export function isAnyOptionalEnabled(flags) {
  return Boolean(flags.inventory || flags.payroll || flags.projects || flags.enterpriseDemo);
}

function parseCliArgs(argv) {
  const options = { writeGenerated: false, root: REPO_ROOT, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--write-generated") options.writeGenerated = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--root") {
      const value = argv[index + 1];
      if (!value) throw new Error("--root requires a directory");
      options.root = resolve(value);
      index += 1;
    }
  }
  return options;
}

const invokedDirectly = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const flags = resolveBuildFlags({ root: cli.root });
    if (cli.writeGenerated) writeGeneratedArtifacts(flags, cli.root);
    if (cli.json) process.stdout.write(`${JSON.stringify(flags)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
