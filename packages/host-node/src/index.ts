// SPDX-License-Identifier: MIT
// Public host-node API. No optional dependency (pg, Turso, sure-state,
// sure-worm, sure-mail, sure-gentic) is imported at module load time.

import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import { openDriver, type OpenDriverOptions } from "./driver.js";
import { initCoreBook, type InitOptions, type InitResult } from "./schema.js";
import { AccountingStore, createAccountingStore } from "./store.js";

export * from "./errors.js";
export * from "./secret-env.js";
export * from "./driver.js";
export * from "./schema.js";
export * from "./store.js";
export * from "./ports.js";
export * from "./coa.js";
export * from "./tx-context.js";
export * from "./modules-policy.js";
export * from "./portfolio.js";
export * from "./vertical-migrations.js";
export * from "./service-journals.js";
export * from "./vertical-outbox.js";
export * from "./vertical-sso.js";
export * from "./vertical-public.js";
export * from "./payment-link.js";
export * from "./vertical-standalone.js";
export {
  createVerticalHostPorts,
  requireCapability,
  type VerticalHostPortsOptions,
  type VerticalWormOptions,
} from "./vertical-ports.js";
export {
  HOST_LICENSE,
  HOST_PACKAGE_VERSION,
  HOST_SOURCE_URL,
  licenseCliNotice,
  licensePayload,
  loadVerticalRegistry,
  renderLicenseHtml,
} from "./vertical-kernel.js";
export type {
  VerticalDistributionMode,
  VerticalLicenseMetadata,
  VerticalRegistryState,
} from "./vertical-kernel.js";
export { createAccountingLeaseLocks } from "./locks.js";
export type { AccountingLease, AccountingLeaseLocks, AccountingLeaseOptions } from "./locks.js";
export { createAccountingAuth } from "./auth.js";
export type {
  AccountingAuth,
  AccountingAuthOptions,
  AccountingRole,
  AuthorizationContext,
  RoleIdentity,
  VerticalRoleAudience,
  VerticalRolePolicy,
  VerticalRbacPolicyInput,
  ActiveMembershipAssignment,
  VerticalAuthorizationInput,
} from "./auth.js";

export interface AccountingHostOptions extends OpenDriverOptions {
  store?: boolean;
}

export interface AccountingHost {
  driver: StoreDriver;
  store: AccountingStore;
  close(): Promise<void>;
}

/** Open a driver and bind an AccountingStore. Does not modify the schema. */
export async function openAccountingHost(options: AccountingHostOptions = {}): Promise<AccountingHost> {
  const driver = await openDriver(options);
  return {
    driver,
    store: createAccountingStore(driver),
    close: () => driver.close(),
  };
}

export interface InitHostResult extends InitResult {
  path?: string;
}

/**
 * Simple-by-default bootstrap: open the configured engine (SQLite unless
 * requested), apply the selected schema modules, and seed the default book +
 * base currency. No auth, WORM, backup, multi-company, or AI ceremony unless
 * explicitly enabled via modules.
 */
export async function initAccountingHost(options: InitOptions & OpenDriverOptions = {}): Promise<InitHostResult> {
  let driver: StoreDriver | undefined;
  try {
    driver = await openDriver(options);
    const result = await initCoreBook(driver, options);
    return { ...result, ...(options.path ? { path: options.path } : {}) };
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError("E_CLI_FAILED", error instanceof Error ? error.message : String(error), undefined, {
      cause: error,
    });
  } finally {
    if (driver) await driver.close();
  }
}

export async function openAccountingStore(options: OpenDriverOptions = {}): Promise<{
  driver: StoreDriver;
  store: AccountingStore;
  close(): Promise<void>;
}> {
  const driver = await openDriver(options);
  return { driver, store: createAccountingStore(driver), close: () => driver.close() };
}
