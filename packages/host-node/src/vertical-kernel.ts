// SPDX-License-Identifier: MIT
// Host-side vertical registry boot validation, distribution mode calculation
// and combined-license / Corresponding Source surface.

import {
  HOST_VERTICAL_API_VERSION,
  assertHostCompatibility,
  assertNoVerticalCollisions,
  validateVerticalManifest,
  type SureVerticalManifest,
  type VerticalReportMeta,
} from "@shing.wong/sure-accounting-model/plugin";
import {
  REGISTERED_VERTICAL_IDS,
  VERTICAL_BUILD_METADATA,
  VERTICAL_DEMO_ENABLED_IDS,
  loadRegisteredVerticals,
  type VerticalBuildMetadata,
} from "./generated/vertical-registry.js";
import { AccountingError } from "./errors.js";

export const HOST_PACKAGE_VERSION = "0.1.0-rc.6";
export const HOST_LICENSE = "MIT";
export const HOST_SOURCE_URL = "https://github.com/ShingWong/sure-accounting";

export type VerticalDistributionMode = "mit-only" | "agpl-combined" | "commercial-combined";

export interface VerticalLicenseMetadata {
  readonly id: string;
  readonly packageName: string;
  readonly version: string;
  readonly commitSha?: string;
  readonly license: string;
  readonly sourceUrl: string;
  readonly demoEnabled: boolean;
}

export interface VerticalRegistryState {
  readonly manifests: readonly SureVerticalManifest[];
  readonly metadata: readonly VerticalLicenseMetadata[];
  readonly distributionMode: VerticalDistributionMode;
  readonly hasCopyleft: boolean;
  readonly notice: string;
}

function licenseMetadata(entry: VerticalBuildMetadata): VerticalLicenseMetadata {
  return Object.freeze({
    id: entry.id,
    packageName: entry.packageName,
    version: entry.version,
    ...(entry.commitSha ? { commitSha: entry.commitSha } : {}),
    license: entry.license,
    sourceUrl: entry.sourceUrl,
    demoEnabled: entry.demoEnabled,
  });
}

function distributionFor(manifests: readonly SureVerticalManifest[]): {
  distributionMode: VerticalDistributionMode;
  hasCopyleft: boolean;
  notice: string;
} {
  const licenses = manifests.map((manifest) => manifest.license.toUpperCase());
  const hasCopyleft = licenses.some(
    (license) => license.includes("AGPL") || license.includes("GPL-3"),
  );
  const hasCommercial = licenses.some((license) => license.includes("LICENSEREF-COMMERCIAL"));
  if (hasCopyleft) {
    return {
      distributionMode: "agpl-combined",
      hasCopyleft,
      notice:
        "This distribution contains MIT kernel components and AGPL-3.0-or-later vertical components subject to applicable combined-distribution license obligations; the MIT kernel's own upstream source remains MIT.",
    };
  }
  if (hasCommercial || manifests.length > 0) {
    return {
      distributionMode: manifests.length === 0 ? "mit-only" : hasCommercial ? "commercial-combined" : "mit-only",
      hasCopyleft: false,
      notice:
        manifests.length === 0
          ? "MIT-licensed sure-accounting kernel distribution with zero bundled verticals."
          : "This distribution contains MIT kernel components and separately licensed vertical components.",
    };
  }
  return {
    distributionMode: "mit-only",
    hasCopyleft: false,
    notice: "MIT-licensed sure-accounting kernel distribution with zero bundled verticals.",
  };
}

let cachedRegistry: Promise<VerticalRegistryState> | undefined;

export async function loadVerticalRegistry(options: { readonly fresh?: boolean } = {}): Promise<VerticalRegistryState> {
  if (!cachedRegistry || options.fresh) {
    cachedRegistry = (async () => {
      let raw: readonly unknown[];
      try {
        raw = await loadRegisteredVerticals();
      } catch (error) {
        throw new AccountingError(
          "E_VERTICAL_MANIFEST",
          `failed to load registered verticals: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      let manifests: readonly SureVerticalManifest[];
      try {
        const checked: SureVerticalManifest[] = [];
        for (const candidate of raw) {
          const validated = validateVerticalManifest(candidate);
          checked.push(assertHostCompatibility(validated, { hostApiVersion: HOST_VERTICAL_API_VERSION }));
        }
        manifests = assertNoVerticalCollisions(checked);
      } catch (error) {
        if (error instanceof AccountingError) throw error;
        throw new AccountingError(
          "E_VERTICAL_MANIFEST",
          error instanceof Error ? error.message : String(error),
        );
      }
      const expectedIds = [...REGISTERED_VERTICAL_IDS].sort();
      const manifestIds = manifests.map((manifest) => manifest.id).sort();
      if (expectedIds.join("\u0000") !== manifestIds.join("\u0000")) {
        throw new AccountingError(
          "E_VERTICAL_MANIFEST",
          "registered vertical build metadata does not match loaded manifests",
          { expectedIds, manifestIds },
        );
      }
      const metadataIds = VERTICAL_BUILD_METADATA.map((entry) => entry.id).sort();
      if (metadataIds.join("\u0000") !== manifestIds.join("\u0000")) {
        throw new AccountingError(
          "E_VERTICAL_MANIFEST",
          "registered vertical build metadata ids are inconsistent",
          { metadataIds, manifestIds },
        );
      }
      for (const manifest of manifests) {
        const meta = VERTICAL_BUILD_METADATA.find((entry) => entry.id === manifest.id);
        if (
          !meta ||
          meta.packageName !== manifest.packageName ||
          meta.version !== manifest.version ||
          meta.license !== manifest.license ||
          meta.sourceUrl !== manifest.sourceUrl
        ) {
          throw new AccountingError(
            "E_VERTICAL_MANIFEST",
            `build metadata for vertical "${manifest.id}" does not match its manifest`,
          );
        }
      }
      const metadata = VERTICAL_BUILD_METADATA.map((entry) =>
        licenseMetadata({
          ...entry,
          demoEnabled: Boolean(manifestDemoIds().includes(entry.id)),
        }),
      );
      const distribution = distributionFor(manifests);
      return Object.freeze({
        manifests,
        metadata: Object.freeze(metadata),
        ...distribution,
      });
    })();
  }
  return cachedRegistry;
}

function manifestDemoIds(): readonly string[] {
  return VERTICAL_DEMO_ENABLED_IDS;
}

export function resetVerticalRegistryCacheForTests(): void {
  cachedRegistry = undefined;
}

export function getVerticalManifestById(
  registry: VerticalRegistryState,
  id: string,
): SureVerticalManifest | undefined {
  return registry.manifests.find((manifest) => manifest.id === id);
}

export function getVerticalReport(
  registry: VerticalRegistryState,
  type: string,
): { readonly manifest: SureVerticalManifest; readonly report: VerticalReportMeta } | undefined {
  for (const manifest of registry.manifests) {
    const report = manifest.reports?.find((entry) => entry.type === type);
    if (report) return { manifest, report };
  }
  return undefined;
}

export function getVerticalByApiPath(
  registry: VerticalRegistryState,
  path: string,
): { readonly manifest: SureVerticalManifest; readonly subPath: string } | undefined {
  for (const manifest of registry.manifests) {
    if (path === manifest.routes.apiPrefix || path.startsWith(`${manifest.routes.apiPrefix}/`)) {
      return { manifest, subPath: path.slice(manifest.routes.apiPrefix.length) || "/" };
    }
  }
  return undefined;
}

export function licensePayload(registry: VerticalRegistryState): Record<string, unknown> {
  return {
    schema: "sure-accounting-license/1",
    distributionMode: registry.distributionMode,
    hasCopyleft: registry.hasCopyleft,
    notice: registry.notice,
    host: {
      name: "sure-accounting",
      version: HOST_PACKAGE_VERSION,
      license: HOST_LICENSE,
      sourceUrl: HOST_SOURCE_URL,
    },
    verticals: registry.metadata.map((entry) => ({
      id: entry.id,
      packageName: entry.packageName,
      version: entry.version,
      ...(entry.commitSha ? { commitSha: entry.commitSha } : {}),
      license: entry.license,
      sourceUrl: entry.sourceUrl,
    })),
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderLicenseHtml(registry: VerticalRegistryState): string {
  const payload = licensePayload(registry);
  const rows = registry.metadata
    .map(
      (entry) =>
        `<tr><td>${escapeHtml(entry.id)}</td><td>${escapeHtml(entry.packageName)}</td><td>${escapeHtml(
          entry.version,
        )}</td><td>${escapeHtml(entry.license)}</td><td><a href="${escapeHtml(
          entry.sourceUrl,
        )}">Corresponding Source</a></td></tr>`,
    )
    .join("\n");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    "<title>sure-accounting License &amp; Source</title>",
    "</head>",
    "<body>",
    "<main>",
    "<h1>sure-accounting License &amp; Corresponding Source</h1>",
    `<p>${escapeHtml(String(payload.notice))}</p>`,
    `<p>Distribution mode: <code>${escapeHtml(registry.distributionMode)}</code></p>`,
    "<h2>Kernel</h2>",
    `<p>sure-accounting ${escapeHtml(HOST_PACKAGE_VERSION)} — ${escapeHtml(HOST_LICENSE)} — <a href="${escapeHtml(
      HOST_SOURCE_URL,
    )}">${escapeHtml(HOST_SOURCE_URL)}</a></p>`,
    "<h2>Bundled Verticals</h2>",
    registry.metadata.length === 0
      ? "<p>No external verticals are bundled in this build.</p>"
      : `<table><thead><tr><th>ID</th><th>Package</th><th>Version</th><th>License</th><th>Source</th></tr></thead><tbody>${rows}</tbody></table>`,
    '<p><a href="/">Back to sure-accounting</a></p>',
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

export function licenseCliNotice(registry: VerticalRegistryState): string {
  const payload = licensePayload(registry);
  const lines = [
    `sure-accounting ${HOST_PACKAGE_VERSION}`,
    `Kernel license: ${HOST_LICENSE} (${HOST_SOURCE_URL})`,
    `Distribution mode: ${registry.distributionMode}`,
    String(payload.notice),
  ];
  for (const entry of registry.metadata) {
    lines.push(
      `- ${entry.id}: ${entry.packageName}@${entry.version} ${entry.license} ${entry.sourceUrl}${
        entry.commitSha ? ` (commit ${entry.commitSha})` : ""
      }`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Convert manifest validator errors to the stable host AccountingError code. */
export function validateRuntimeVerticalManifest(value: unknown): SureVerticalManifest {
  try {
    const manifest = validateVerticalManifest(value);
    return assertHostCompatibility(manifest, { hostApiVersion: HOST_VERTICAL_API_VERSION });
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError(
      "E_VERTICAL_MANIFEST",
      error instanceof Error ? error.message : String(error),
    );
  }
}
