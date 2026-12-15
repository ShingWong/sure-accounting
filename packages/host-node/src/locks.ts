// SPDX-License-Identifier: MIT
// Opt-in cooperative lease locks. @shing.wong/sure-state is imported lazily
// inside this factory, so default Core GL boot never loads it.

import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import { placeholderStyleFor, sqlExecutorFor } from "./driver.js";

export interface AccountingLease {
  key: string;
  owner: string;
  fenceToken: number;
  acquiredAt: number;
  expiresAt: number;
}

export interface AccountingLeaseLocks {
  acquire(key: string, owner: string, options?: { ttlMs?: number }): Promise<AccountingLease>;
  renew(lease: AccountingLease, options?: { ttlMs?: number }): Promise<AccountingLease>;
  release(lease: AccountingLease): Promise<boolean>;
  get(key: string): Promise<AccountingLease | null>;
  checkFence(key: string, fenceToken: number): Promise<boolean>;
  assertFence(key: string, fenceToken: number): Promise<void>;
}

export interface AccountingLeaseOptions {
  driver: StoreDriver;
  ttlMs?: number;
  now?: () => number;
  table?: string;
}

export async function createAccountingLeaseLocks(
  options: AccountingLeaseOptions,
): Promise<AccountingLeaseLocks> {
  const state = await import("@shing.wong/sure-state");
  const executor = sqlExecutorFor(options.driver);
  const store = state.createSqlLeaseLockStore({
    executor,
    placeholder: placeholderStyleFor(options.driver),
    autoInit: true,
    ...(options.table ? { table: options.table } : {}),
  });
  const manager = state.createLeaseLockManager({
    store,
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  return {
    async acquire(key, owner, acquireOptions = {}) {
      try {
        return await manager.acquire(key, owner, acquireOptions);
      } catch (error) {
        if (error instanceof state.LeaseConflictError || (error as { code?: string })?.code === "CONFLICT") {
          throw new AccountingError(
            "E_LOCK_HELD",
            error instanceof Error ? error.message : "resource lease is held by another actor",
            { key },
            { cause: error },
          );
        }
        throw error;
      }
    },
    async renew(lease, renewOptions = {}) {
      try {
        return await manager.renew(lease, renewOptions);
      } catch (error) {
        if (error instanceof state.LeaseConflictError || (error as { code?: string })?.code === "CONFLICT") {
          throw new AccountingError(
            "E_LOCK_EXPIRED",
            error instanceof Error ? error.message : "lease expired or fence token is stale",
            { key: lease.key },
            { cause: error },
          );
        }
        throw error;
      }
    },
    async release(lease) {
      try {
        return await manager.release(lease);
      } catch {
        return false;
      }
    },
    get(key) {
      return manager.get(key);
    },
    checkFence(key, fenceToken) {
      return manager.checkFence(key, fenceToken);
    },
    async assertFence(key, fenceToken) {
      try {
        await manager.assertFence(key, fenceToken);
      } catch (error) {
        throw new AccountingError(
          "E_LOCK_EXPIRED",
          error instanceof Error ? error.message : "lease fence token is stale",
          { key },
          { cause: error },
        );
      }
    },
  };
}
