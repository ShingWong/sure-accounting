// SPDX-License-Identifier: MIT
// Lazy operations CLI handlers for branding and synthetic demo-company
// workflows. Imported only when branding.* or demo.* commands run so the
// default doctor cold-start path never loads sure-document or demo seeding.

import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CliError, flagBool, flagString, type Context, type Flags } from "./framework.js";
import { assertCliGlobalAdmin, assertCliSession, authorizeGl, openHost, readCliSessionToken, resolveAuthorizedBook } from "./gl.js";

function readRegularFileBounded(path: string, maxBytes: number, label: string): Buffer {
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new CliError("E_CLI_ARGS", `${label} must be a regular non-symlink file`, 2);
  }
  if (info.size > maxBytes) {
    throw new CliError("E_SVG", `${label} exceeds ${maxBytes} bytes`, 1);
  }
  return readFileSync(path);
}

async function readStdinAll(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk as string, "utf8");
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw new CliError("E_SVG", `stdin input exceeds ${maxBytes} bytes`, 1);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function optionalPositiveIntFlag(flags: Flags, name: string): number | undefined {
  const raw = flagString(flags, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliError("E_CLI_ARGS", `--${name} must be a non-negative integer`, 2);
  }
  return Number(raw.trim());
}

export async function runOperationsCommand(name: string, flags: Flags, ctx: Context): Promise<Record<string, unknown>> {
  const opened = await openHost(flags, ctx);
  const { host, driver, store } = opened;
  try {
    await assertCliSession(host, driver, flags, ctx);
    if (name.startsWith("demo.")) {
      const demo = await import("@shing.wong/sure-accounting-host-node/demo");
      const requestedCompany = flagString(flags, "company-id");
      let auth: Awaited<ReturnType<typeof authorizeGl>> = null;
      if (name === "demo.create" || name === "demo.reset" || name === "demo.remove") {
        auth = await assertCliGlobalAdmin(host, driver, flags, ctx, "demo administration");
      } else if (name === "demo.status") {
        try {
          auth = await authorizeGl(host, driver, flags, ctx, "report:read", demo.EXAMPLE_COMPANY_ID);
        } catch (error) {
          if (error instanceof CliError && error.code === "E_AUTH_DENIED") {
            auth = await assertCliGlobalAdmin(host, driver, flags, ctx, "demo status");
          } else {
            throw error;
          }
        }
      } else {
        throw new CliError("E_CLI_UNSUPPORTED", `unknown command '${name}'`, 2);
      }
      void readCliSessionToken;
      const common = {
        companyId: requestedCompany ?? demo.EXAMPLE_COMPANY_ID,
        ...(flagString(flags, "as-of") ? { asOf: flagString(flags, "as-of")! } : {}),
        ...(flagString(flags, "assign") ? { assignEmail: flagString(flags, "assign")! } : {}),
        ...(auth ? { actorId: auth.identity.id, actorRoles: auth.roles } : {}),
      };
      if (name === "demo.status") {
        return { status: await demo.demoStatus(driver, store, common) };
      }
      if (name === "demo.create") {
        return (await demo.createDemoCompany(driver, store, common)) as unknown as Record<string, unknown>;
      }
      if (name === "demo.reset") {
        if (!flagBool(flags, "yes")) throw new CliError("E_CLI_ARGS", "demo reset requires --yes confirmation", 2);
        return (await demo.resetDemoCompany(driver, store, { ...common, confirm: true })) as unknown as Record<string, unknown>;
      }
      if (name === "demo.remove") {
        if (!flagBool(flags, "yes")) throw new CliError("E_CLI_ARGS", "demo remove requires --yes confirmation", 2);
        return (await demo.removeDemoCompany(driver, store, { ...common, confirm: true })) as unknown as Record<string, unknown>;
      }
    }

    if (name.startsWith("branding.")) {
      const branding = await import("@shing.wong/sure-accounting-host-node/branding");
      if (name === "branding.show") {
        const { companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "report:read");
        const record = await branding.getBranding(driver, { companyId });
        return { branding: record };
      }
      if (name === "branding.set") {
        const { companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "company:manage");
        const input: Record<string, unknown> = { companyId };
        if (flags.values.has("display-name")) input.displayName = flagString(flags, "display-name") ?? null;
        if (flags.values.has("legal-name")) input.legalName = flagString(flags, "legal-name") ?? null;
        if (flags.values.has("address")) {
          const raw = flagString(flags, "address");
          input.addressLines = raw === undefined || raw === ""
            ? null
            : raw.split(/\r?\n|\|/).map((line) => line.trim()).filter(Boolean);
        }
        if (flags.values.has("email")) input.email = flagString(flags, "email") ?? null;
        if (flags.values.has("phone")) input.phone = flagString(flags, "phone") ?? null;
        if (flags.values.has("website")) input.website = flagString(flags, "website") ?? null;
        if (flags.values.has("tax-id")) input.taxId = flagString(flags, "tax-id") ?? null;
        if (flags.values.has("footer")) input.invoiceFooter = flagString(flags, "footer") ?? null;
        if (flags.values.has("terms")) input.invoiceTerms = flagString(flags, "terms") ?? null;
        if (flags.values.has("payment-instructions")) input.paymentInstructions = flagString(flags, "payment-instructions") ?? null;
        if (flags.values.has("invoice-prefix")) input.invoicePrefix = flagString(flags, "invoice-prefix") ?? null;
        if (flags.values.has("invoice-number-pattern")) input.invoiceNumberPattern = flagString(flags, "invoice-number-pattern") ?? null;
        if (flags.values.has("color")) input.accentColor = flagString(flags, "color") ?? null;
        const expectedVersion = optionalPositiveIntFlag(flags, "expected-version");
        if (expectedVersion !== undefined) input.expectedVersion = expectedVersion;
        const record = await branding.setBranding(driver, input as never);
        return { branding: record };
      }
      if (name === "branding.logo") {
        const { companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "company:manage");
        const input: Record<string, unknown> = { companyId };
        const fileRaw = flagString(flags, "file");
        const content = flagString(flags, "content");
        if (fileRaw !== undefined && content !== undefined) {
          throw new CliError("E_CLI_ARGS", "branding logo accepts --file or --content, not both", 2);
        }
        if (fileRaw !== undefined && flagBool(flags, "base64")) {
          throw new CliError("E_CLI_ARGS", "branding logo --file accepts raw SVG; use --content <base64> --base64 for base64 input", 2);
        }
        const maxBytes = 32768;
        if (fileRaw !== undefined) {
          const text = fileRaw === "-" ? await readStdinAll(maxBytes) : readRegularFileBounded(resolve(fileRaw), maxBytes, "logo file").toString("utf8");
          if (Buffer.byteLength(text, "utf8") > maxBytes) throw new CliError("E_SVG", `logo exceeds ${maxBytes} bytes`, 1);
          input.svg = text;
        } else if (content !== undefined) {
          if (flagBool(flags, "base64")) input.base64 = content;
          else input.svg = content;
        } else {
          throw new CliError("E_CLI_ARGS", "branding logo requires --file <path|-> or --content <svg|base64>", 2);
        }
        if (flags.values.has("alt")) input.alt = flagString(flags, "alt") ?? null;
        const maxHeight = optionalPositiveIntFlag(flags, "max-height");
        if (maxHeight !== undefined) input.maxHeight = maxHeight;
        if (flags.values.has("monochrome")) input.monochrome = flagBool(flags, "monochrome");
        const expectedVersion = optionalPositiveIntFlag(flags, "expected-version");
        if (expectedVersion !== undefined) input.expectedVersion = expectedVersion;
        const record = await branding.setBrandingLogo(driver, input as never);
        return { branding: record };
      }
      if (name === "branding.clear-logo") {
        const { companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "company:manage");
        const expectedVersion = optionalPositiveIntFlag(flags, "expected-version");
        const record = await branding.clearBrandingLogo(driver, {
          companyId,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
        return { branding: record };
      }
    }
    throw new CliError("E_CLI_UNSUPPORTED", `unknown command '${name}'`, 2);
  } finally {
    await driver.close();
  }
}
