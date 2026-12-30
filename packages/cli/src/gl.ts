// SPDX-License-Identifier: MIT
// General Ledger command handlers. This module is dynamically imported only
// when a GL or GnuCash command runs, keeping the doctor cold-start path tiny.
// The GnuCash bridge module itself is imported dynamically only inside the
// gnucash.* handlers.

import { basename, dirname, join, resolve } from "node:path";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import {
  CliError,
  dbTarget,
  flagBool,
  flagString,
  isRecord,
  structuredValue,
  type Context,
  type Flags,
} from "./framework.js";
import {
  assertRollbackTxEligible,
  createDryRunDriver,
  currentSchemaSequenceTables,
  planOnlyEnvelope,
  readNoopEnvelope,
  rollbackTxEnvelope,
  type DryRunSideEffect,
} from "./dry-run.js";
import { DRY_RUN_INVENTORY } from "./dry-run-inventory.js";

type HostModule = typeof import("@shing.wong/sure-accounting-host-node");
type Store = import("@shing.wong/sure-accounting-host-node").AccountingStore;
type Rational = { num: bigint; denom: bigint };

const ACCOUNTING_ROLE_SET = new Set([
  "system_admin",
  "company_owner",
  "controller",
  "bookkeeper",
  "ap_ar_clerk",
  "auditor",
  "agent_scoped",
]);
const SELF_ASSERTED_AUTH_FLAGS = [
  "role",
  "actor",
  "created-by",
  "approved-by",
  "posted-by",
  "mfa-verified",
  "started-by",
  "closed-by",
  "reviewed-by",
];

interface AuthzResult {
  identity: { id: string; email?: string };
  roles: string[];
  mfaAuthenticated: boolean;
  mfaEnabled: boolean;
  mfaMethod?: string;
}

/** Centralized CLI session token lookup (env + --agent secret inputs). */
export function readCliSessionToken(ctx: Context): string | undefined {
  const fromEnv =
    ctx.env.SURE_ACCOUNTING_SESSION_TOKEN && ctx.env.SURE_ACCOUNTING_SESSION_TOKEN.length > 0
      ? ctx.env.SURE_ACCOUNTING_SESSION_TOKEN
      : ctx.env.SURE_ACCOUNTING_TOKEN && ctx.env.SURE_ACCOUNTING_TOKEN.length > 0
        ? ctx.env.SURE_ACCOUNTING_TOKEN
        : undefined;
  if (fromEnv) return fromEnv;
  for (const key of ["token", "sessiontoken", "session_token"]) {
    const value = ctx.inputs[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/** Authenticate an active-auth CLI session before any book/target lookup. */
export async function assertCliSession(
  host: HostModule,
  driver: import("@shing.wong/sure-store").StoreDriver,
  flags: Flags,
  ctx: Context,
): Promise<void> {
  const status = await host.schemaStatus(driver, { profile: "all" });
  const active =
    status.actualTables.includes("users") &&
    status.actualTables.includes("sure_state_sessions");
  if (!active) return;
  for (const name of SELF_ASSERTED_AUTH_FLAGS) {
    if (flags.values.has(name) || flags.structured.has(name)) {
      throw new CliError(
        "E_AUTH_DENIED",
        `self-asserted --${name} override is not allowed while the auth module is active`,
        3,
      );
    }
  }
  const token = readCliSessionToken(ctx);
  if (!token) {
    throw new CliError(
      "E_AUTH_UNAUTHENTICATED",
      "auth module is active; provide a session token via SURE_ACCOUNTING_SESSION_TOKEN or stdin",
      3,
    );
  }
  const auth = await host.createAccountingAuth({ driver });
  const session = await auth.getSession(token);
  if (!session) {
    throw new CliError("E_AUTH_UNAUTHENTICATED", "invalid or expired session token", 3);
  }
  if (session.mfaVerified === false) {
    throw new CliError("E_MFA_REQUIRED", "MFA verification is required before this action", 3);
  }
}

export async function authorizeGl(
  host: HostModule,
  driver: import("@shing.wong/sure-store").StoreDriver,
  flags: Flags,
  ctx: Context,
  action: string,
  companyId: string,
  extra: { creatorId?: string | null } = {},
): Promise<AuthzResult | null> {
  const status = await host.schemaStatus(driver, { profile: "all" });
  const active =
    status.actualTables.includes("users") &&
    status.actualTables.includes("sure_state_sessions");
  const roleFlag = flagString(flags, "role");
  if (!active) {
    if (roleFlag !== undefined && !ACCOUNTING_ROLE_SET.has(roleFlag)) {
      throw new CliError("E_CLI_ARGS", `unknown accounting role "${roleFlag}"`, 2);
    }
    return null;
  }
  for (const name of SELF_ASSERTED_AUTH_FLAGS) {
    if (flags.values.has(name) || flags.structured.has(name)) {
      throw new CliError(
        "E_AUTH_DENIED",
        `self-asserted --${name} override is not allowed while the auth module is active`,
        3,
      );
    }
  }
  const token = readCliSessionToken(ctx);
  if (!token) {
    throw new CliError(
      "E_AUTH_UNAUTHENTICATED",
      "auth module is active; provide a session token via SURE_ACCOUNTING_SESSION_TOKEN or stdin",
      3,
    );
  }
  const auth = await host.createAccountingAuth({ driver });
  const session = await auth.getSession(token);
  if (!session) {
    throw new CliError("E_AUTH_UNAUTHENTICATED", "invalid or expired session token", 3);
  }
  if (session.mfaVerified === false) {
    throw new CliError("E_MFA_REQUIRED", "MFA verification is required before this action", 3);
  }
  if (!auth.isMfaEnabled(session.identity.id)) {
    const requirement = await auth.mfaRequirement(session.identity.id, companyId);
    if (requirement.required) {
      throw new CliError(
        "E_MFA_REQUIRED",
        requirement.reason ?? "MFA enrollment is required by company policy",
        3,
      );
    }
  }
  const context: { companyId: string; creatorId?: string } = { companyId };
  if (extra.creatorId) context.creatorId = extra.creatorId;
  await auth.authorize(session.identity, action, context);
  const roles = await auth.rolesFor(session.identity.id, companyId);
  const mfaEnabled = auth.isMfaEnabled(session.identity.id);
  const user = await auth.getUser(session.identity.id);
  if (user?.isSystemAdmin && !roles.includes("system_admin")) roles.push("system_admin");
  if (action === "backup:run" && status.actualTables.includes("companies")) {
    // Presence of the multi-company schema module activates the global
    // backup/restore system_admin requirement (matching server.ts).
    if (!user?.isSystemAdmin && !roles.includes("system_admin")) {
      throw new CliError(
        "E_AUTH_DENIED",
        "database backup/restore requires system_admin in an auth-active multi-company instance",
        3,
      );
    }
  }
  return {
    identity: session.identity,
    roles,
    mfaAuthenticated: session.mfaAuthenticated === true,
    mfaEnabled,
    ...(session.mfaMethod ? { mfaMethod: session.mfaMethod } : {}),
  };
}

export async function assertCliGlobalAdmin(
  host: HostModule,
  driver: import("@shing.wong/sure-store").StoreDriver,
  flags: Flags,
  ctx: Context,
  action: string,
): Promise<AuthzResult | null> {
  await assertCliSession(host, driver, flags, ctx);
  const status = await host.schemaStatus(driver, { profile: "all" });
  const active = status.actualTables.includes("users") && status.actualTables.includes("sure_state_sessions");
  if (!active) return null;
  const token = readCliSessionToken(ctx);
  if (!token) {
    throw new CliError("E_AUTH_UNAUTHENTICATED", "auth module is active; provide a session token via SURE_ACCOUNTING_SESSION_TOKEN or stdin", 3);
  }
  const auth = await host.createAccountingAuth({ driver });
  const session = await auth.getSession(token);
  if (!session) throw new CliError("E_AUTH_UNAUTHENTICATED", "invalid or expired session token", 3);
  if (session.mfaVerified === false) {
    throw new CliError("E_MFA_REQUIRED", "MFA verification is required before this action", 3);
  }
  const user = await auth.getUser(session.identity.id);
  if (!user || user.status !== "active") {
    throw new CliError("E_AUTH_UNAUTHENTICATED", "invalid or expired session token", 3);
  }
  if (!auth.isMfaEnabled(user.id)) {
    const requirement = await auth.mfaRequirement(user.id);
    if (requirement.required) {
      throw new CliError("E_MFA_REQUIRED", requirement.reason ?? "MFA enrollment is required by company policy", 3);
    }
  }
  let isAdmin = user.isSystemAdmin;
  if (!isAdmin) {
    const memberships = await auth.membershipsForUser(user.id);
    const companies = await host.listCompanies(driver);
    const demoIds = new Set(companies.filter((entry) => entry.isDemo).map((entry) => entry.id));
    isAdmin = memberships.some((entry) => entry.roles.includes("system_admin") && !demoIds.has(entry.companyId));
  }
  if (!isAdmin) throw new CliError("E_AUTH_DENIED", `${action} requires system_admin`, 3);
  return {
    identity: session.identity,
    roles: ["system_admin"],
    mfaAuthenticated: session.mfaAuthenticated === true,
    mfaEnabled: auth.isMfaEnabled(user.id),
    ...(session.mfaMethod ? { mfaMethod: session.mfaMethod } : {}),
  };
}

export async function resolveAuthorizedBook(
  host: HostModule,
  opened: { host: HostModule; driver: import("@shing.wong/sure-store").StoreDriver; store: Store },
  flags: Flags,
  ctx: Context,
  action: string,
  extra: { creatorId?: string | null } = {},
): Promise<{
  book: NonNullable<Awaited<ReturnType<Store["getBook"]>>>;
  companyId: string;
  auth: AuthzResult | null;
}> {
  const requested = flagString(flags, "company-id");
  let auth: AuthzResult | null = null;
  if (requested) {
    auth = await authorizeGl(host, opened.driver, flags, ctx, action, requested, extra);
  }
  const resolved = await resolveBook(opened.store, flags);
  if (!auth || resolved.companyId !== requested) {
    auth = await authorizeGl(host, opened.driver, flags, ctx, action, resolved.companyId, extra);
  }
  return { ...resolved, auth };
}

function authRoleOptions(auth: AuthzResult | null, flags: Flags): {
  actorRole?: string;
  actorRoles?: string[];
} {
  if (auth) return { actorRoles: auth.roles };
  const role = flagString(flags, "role");
  return role ? { actorRole: role } : {};
}

interface OpenHost {
  host: HostModule;
  driver: import("@shing.wong/sure-store").StoreDriver;
  store: Store;
  sideEffects?: DryRunSideEffect[];
}

function gcdBig(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const next = a % b;
    a = b;
    b = next;
  }
  return a === 0n ? 1n : a;
}

function normalizeRationalParts(num: bigint, denom: bigint, label: string): Rational {
  if (denom === 0n) throw new CliError("E_CLI_ARGS", `${label} denominator must be non-zero`, 2);
  let n = num;
  let d = denom;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  if (n === 0n) return { num: 0n, denom: 1n };
  const divisor = gcdBig(n, d);
  return { num: n / divisor, denom: d / divisor };
}

const MAX_DECIMAL_DIGITS = 32;
function assertDigitCap(digits: string, label: string): void {
  const count = digits.startsWith("-") ? digits.length - 1 : digits.length;
  if (count > MAX_DECIMAL_DIGITS) {
    throw new CliError("E_CLI_ARGS", `${label} exceeds ${MAX_DECIMAL_DIGITS} digits`, 2);
  }
}

function parseExactScalar(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new CliError("E_CLI_ARGS", `${label} must be an exact safe integer, decimal string or bigint`, 2);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (/^-?\d+$/.test(text)) {
      assertDigitCap(text, label);
      return BigInt(text);
    }
  }
  throw new CliError("E_CLI_ARGS", `${label} must be an exact integer`, 2);
}

function parseRationalToken(value: unknown, label: string): Rational {
  if (isRecord(value)) {
    return normalizeRationalParts(
      parseExactScalar(value.num, `${label}.num`),
      value.denom === undefined ? 1n : parseExactScalar(value.denom, `${label}.denom`),
      label,
    );
  }
  if (typeof value === "bigint") return { num: value, denom: 1n };
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new CliError("E_CLI_ARGS", `${label} must not use floating-point numbers; pass an exact string`, 2);
    }
    return { num: BigInt(value), denom: 1n };
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (/^-?\d+$/.test(text)) {
      assertDigitCap(text, label);
      return { num: BigInt(text), denom: 1n };
    }
    if (/^-?\d+\.\d+$/.test(text)) {
      const negative = text.startsWith("-");
      const unsigned = negative ? text.slice(1) : text;
      const [whole, fraction] = unsigned.split(".");
      assertDigitCap(`${whole}${fraction}`, label);
      const num = BigInt(`${whole}${fraction}`);
      const denom = 10n ** BigInt(fraction!.length);
      return normalizeRationalParts(negative ? -num : num, denom, label);
    }
    const slash = /^(-?\d+)\s*\/\s*(-?\d+)$/.exec(text);
    if (slash) {
      assertDigitCap(slash[1]!, `${label}.num`);
      assertDigitCap(slash[2]!, `${label}.denom`);
      return normalizeRationalParts(BigInt(slash[1]!), BigInt(slash[2]!), label);
    }
  }
  throw new CliError("E_CLI_ARGS", `${label} is not a valid exact rational amount`, 2);
}

function wireRational(value: Rational): { num: string; denom: string } {
  return { num: value.num.toString(), denom: value.denom.toString() };
}

function wireTransaction(tx: import("@shing.wong/sure-accounting-host-node").TransactionRecord): Record<string, unknown> {
  return {
    id: tx.id,
    companyId: tx.companyId,
    bookId: tx.bookId,
    currencyId: tx.currencyId,
    num: tx.num,
    postDate: tx.postDate,
    enterDate: tx.enterDate,
    description: tx.description,
    status: tx.status,
    idempotencyKey: tx.idempotencyKey,
    reversesTxId: tx.reversesTxId,
    createdBy: tx.createdBy,
    lastEditedBy: tx.lastEditedBy,
    approvedBy: tx.approvedBy,
    postedBy: tx.postedBy,
    postedAt: tx.postedAt,
    periodId: tx.periodId,
    version: tx.version,
    createdAt: tx.createdAt,
    updatedAt: tx.updatedAt,
    attachments: tx.attachments,
    splits: tx.splits.map((split) => ({
      id: split.id,
      txId: split.txId,
      accountId: split.accountId,
      memo: split.memo,
      action: split.action,
      reconcileState: split.reconcileState,
      reconcileDate: split.reconcileDate,
      value: wireRational({ num: split.valueNum, denom: split.valueDenom }),
      quantity: wireRational({ num: split.quantityNum, denom: split.quantityDenom }),
      lineOrder: split.lineOrder,
    })),
  };
}

function wireAccount(account: import("@shing.wong/sure-accounting-host-node").AccountRecord): Record<string, unknown> {
  return {
    id: account.id,
    companyId: account.companyId,
    bookId: account.bookId,
    code: account.code,
    name: account.name,
    accountType: account.accountType,
    commodityId: account.commodityId,
    commodityScu: account.commodityScu.toString(),
    nonStdScu: account.nonStdScu,
    parentId: account.parentId,
    description: account.description,
    hidden: account.hidden,
    placeholder: account.placeholder,
    normalBalance: account.normalBalance,
    archived: account.archived,
    version: account.version,
  };
}

function wirePeriod(period: import("@shing.wong/sure-accounting-host-node").PeriodRecord): Record<string, unknown> {
  return {
    id: period.id,
    companyId: period.companyId,
    bookId: period.bookId,
    name: period.name,
    startDate: period.startDate,
    endDate: period.endDate,
    status: period.status,
    closedBy: period.closedBy,
    closedAt: period.closedAt,
    closingTxId: period.closingTxId,
    version: period.version,
  };
}

export async function openHost(
  flags: Flags,
  ctx: Context,
  options: { dryRun?: boolean } = {},
): Promise<OpenHost> {
  const effectiveDryRun = options.dryRun ?? flagBool(flags, "dry-run");
  const target = dbTarget(flags, ctx.env);
  if (target.engine !== "sqlite" && target.engine !== "turso" && target.engine !== "postgres") {
    throw new CliError("E_CLI_ARGS", `unsupported engine "${target.engine}"`, 2);
  }
  if (
    effectiveDryRun &&
    target.engine !== "postgres" &&
    target.path &&
    !target.path.startsWith(":") &&
    !existsSync(target.path)
  ) {
    throw new CliError(
      "E_DB_NOT_FOUND",
      `database file does not exist (dry-run will not create one): ${target.path}`,
      1,
    );
  }
  const host = await import("@shing.wong/sure-accounting-host-node");
  const baseDriver = await host.openDriver({
    engine: target.engine,
    ...(target.path ? { path: target.path } : {}),
    ...(target.connectionString ? { connectionString: target.connectionString } : {}),
  });
  if (effectiveDryRun) {
    const sideEffects: DryRunSideEffect[] = [];
    const driver = createDryRunDriver(baseDriver, (entry) => { sideEffects.push(entry); });
    const store = host.createAccountingStore(driver, {
      dryRunCollector: (entry) => {
        if (!sideEffects.some((existing) => existing.kind === entry.kind && existing.action === entry.action)) {
          sideEffects.push(entry);
        }
      },
    });
    return { host, driver, store, sideEffects };
  }
  const store = host.createAccountingStore(baseDriver);
  return { host, driver: baseDriver, store, sideEffects: [] };
}

export async function resolveBook(
  store: Store,
  flags: Flags,
): Promise<{ book: NonNullable<Awaited<ReturnType<Store["getBook"]>>>; companyId: string }> {
  const bookId = flagString(flags, "book-id");
  const requestedCompany = flagString(flags, "company-id");
  const book = await store.getBook(bookId, requestedCompany);
  if (!book) throw new CliError("E_COMPANY_NOT_FOUND", "no active book found", 1);
  if (requestedCompany && requestedCompany !== book.companyId) {
    throw new CliError(
      "E_COMPANY_NOT_FOUND",
      `book "${book.id}" does not belong to company "${requestedCompany}"`,
      1,
    );
  }
  return { book, companyId: book.companyId };
}

export async function resolveAccountOrThrow(
  store: Store,
  bookId: string,
  identifier: string,
  companyId: string,
): Promise<import("@shing.wong/sure-accounting-host-node").AccountRecord> {
  const account = await store.resolveAccount(bookId, identifier, companyId);
  if (!account) {
    throw new CliError(
      "E_ACCOUNT_NOT_FOUND",
      `account "${identifier}" does not exist in the active book`,
      1,
    );
  }
  return account;
}

async function resolveCurrency(
  store: Store,
  flags: Flags,
  companyId: string,
): Promise<import("@shing.wong/sure-accounting-host-node").CommodityRecord> {
  const identifier = flagString(flags, "currency") ?? flagString(flags, "commodity");
  if (identifier) {
    const commodity = await store.getCommodity(identifier, companyId);
    if (!commodity) {
      throw new CliError(
        "E_COMPANY_NOT_FOUND",
        `commodity "${identifier}" does not exist in company "${companyId}"`,
        1,
      );
    }
    return commodity;
  }
  return store.getDefaultCommodity(companyId);
}

const SPLIT_KEYS = new Set([
  "account",
  "accountId",
  "accountCode",
  "amount",
  "debit",
  "credit",
  "value",
  "valueNum",
  "valueDenom",
  "quantity",
  "quantityNum",
  "quantityDenom",
  "memo",
  "action",
  "lineOrder",
]);

async function parseSplits(
  store: Store,
  flags: Flags,
  bookId: string,
  companyId: string,
): Promise<import("@shing.wong/sure-accounting-host-node").SplitRecordInput[]> {
  const raw = structuredValue(flags, "splits");
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CliError("E_CLI_ARGS", "splits must be a non-empty JSON array", 2);
  }
  const splits: import("@shing.wong/sure-accounting-host-node").SplitRecordInput[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!isRecord(item)) {
      throw new CliError("E_CLI_ARGS", `splits[${index}] must be an object`, 2);
    }
    for (const key of Object.keys(item)) {
      if (!SPLIT_KEYS.has(key)) {
        throw new CliError("E_CLI_ARGS", `splits[${index}] has unknown field "${key}"`, 2);
      }
    }
    let accountId: string;
    const explicitId = item.accountId;
    const accountRef = item.account ?? item.accountCode;
    if (typeof explicitId === "string" && explicitId.length > 0) {
      accountId = explicitId;
      if (accountRef !== undefined) {
        throw new CliError("E_CLI_ARGS", `splits[${index}] cannot set both accountId and account`, 2);
      }
    } else if (typeof accountRef === "string" && accountRef.length > 0) {
      const resolved = await resolveAccountOrThrow(store, bookId, accountRef, companyId);
      accountId = resolved.id;
    } else if (typeof accountRef === "number") {
      const resolved = await resolveAccountOrThrow(store, bookId, String(accountRef), companyId);
      accountId = resolved.id;
    } else {
      throw new CliError("E_CLI_ARGS", `splits[${index}] requires an account id or code`, 2);
    }

    const amountKeys = ["amount", "debit", "credit", "value"].filter(
      (key) => item[key] !== undefined,
    );
    const rawNumKeys = [item.valueNum, item.valueDenom].filter((value) => value !== undefined).length;
    if (amountKeys.length + (rawNumKeys > 0 ? 1 : 0) !== 1) {
      throw new CliError(
        "E_CLI_ARGS",
        `splits[${index}] requires exactly one of amount, debit, credit, value or valueNum/valueDenom`,
        2,
      );
    }
    if (amountKeys.length === 2 && amountKeys.includes("debit") && amountKeys.includes("credit")) {
      throw new CliError("E_CLI_ARGS", `splits[${index}] cannot set both debit and credit`, 2);
    }
    let value: Rational;
    if (item.amount !== undefined) {
      value = parseRationalToken(item.amount, `splits[${index}].amount`);
    } else if (item.value !== undefined) {
      value = parseRationalToken(item.value, `splits[${index}].value`);
    } else if (item.debit !== undefined) {
      const parsed = parseRationalToken(item.debit, `splits[${index}].debit`);
      if (parsed.num < 0n) throw new CliError("E_CLI_ARGS", `splits[${index}].debit must be non-negative`, 2);
      value = parsed;
    } else if (item.credit !== undefined) {
      const parsed = parseRationalToken(item.credit, `splits[${index}].credit`);
      if (parsed.num < 0n) throw new CliError("E_CLI_ARGS", `splits[${index}].credit must be non-negative`, 2);
      value = { num: -parsed.num, denom: parsed.denom };
    } else {
      const num = parseExactScalar(item.valueNum, `splits[${index}].valueNum`);
      const denom =
        item.valueDenom === undefined ? 1n : parseExactScalar(item.valueDenom, `splits[${index}].valueDenom`);
      if (denom <= 0n) throw new CliError("E_CLI_ARGS", `splits[${index}].valueDenom must be positive`, 2);
      value = { num, denom };
    }

    let quantity: Rational | undefined;
    if (item.quantity !== undefined) {
      quantity = parseRationalToken(item.quantity, `splits[${index}].quantity`);
    } else if (item.quantityNum !== undefined) {
      const num = parseExactScalar(item.quantityNum, `splits[${index}].quantityNum`);
      const denom =
        item.quantityDenom === undefined
          ? 1n
          : parseExactScalar(item.quantityDenom, `splits[${index}].quantityDenom`);
      if (denom <= 0n) throw new CliError("E_CLI_ARGS", `splits[${index}].quantityDenom must be positive`, 2);
      quantity = { num, denom };
    } else if (item.quantityDenom !== undefined) {
      throw new CliError("E_CLI_ARGS", `splits[${index}].quantityDenom requires quantityNum`, 2);
    }
    const memo = item.memo;
    if (memo !== undefined && memo !== null && typeof memo !== "string") {
      throw new CliError("E_CLI_ARGS", `splits[${index}].memo must be a string`, 2);
    }
    const action = item.action;
    if (action !== undefined && action !== null && typeof action !== "string") {
      throw new CliError("E_CLI_ARGS", `splits[${index}].action must be a string`, 2);
    }
    let lineOrder: number | undefined;
    if (item.lineOrder !== undefined) {
      if (typeof item.lineOrder !== "number" || !Number.isInteger(item.lineOrder) || item.lineOrder < 0) {
        throw new CliError("E_CLI_ARGS", `splits[${index}].lineOrder must be a non-negative integer`, 2);
      }
      lineOrder = item.lineOrder;
    }
    splits.push({
      accountId,
      valueNum: value.num,
      valueDenom: value.denom,
      ...(quantity
        ? { quantityNum: quantity.num, quantityDenom: quantity.denom }
        : {}),
      ...(memo !== undefined ? { memo: memo as string | null } : {}),
      ...(action !== undefined ? { action: action as string | null } : {}),
      ...(lineOrder !== undefined ? { lineOrder } : {}),
    });
  }
  return splits;
}

function parseAttachments(flags: Flags): string[] | undefined {
  if (!flags.values.has("attachments") && !flags.structured.has("attachments")) return undefined;
  const raw = flags.structured.has("attachments")
    ? flags.structured.get("attachments")
    : flagString(flags, "attachments");
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim().toLowerCase()).filter((item) => item.length > 0);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return [];
    return trimmed
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0);
  }
  throw new CliError("E_CLI_ARGS", "--attachments must be a comma-separated SHA-256 list or string array", 2);
}

function parsePositiveInt(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliError("E_CLI_ARGS", `${label} must be a non-negative integer`, 2);
  }
  return Number(raw.trim());
}

function buildAccountTree(
  accounts: Array<import("@shing.wong/sure-accounting-host-node").AccountRecord>,
): Array<Record<string, unknown>> {
  interface Node {
    account: import("@shing.wong/sure-accounting-host-node").AccountRecord;
    children: Node[];
  }
  const nodes = new Map<string, Node>();
  for (const account of accounts) nodes.set(account.id, { account, children: [] });
  const roots: Node[] = [];
  for (const node of nodes.values()) {
    const parent = node.account.parentId ? nodes.get(node.account.parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (list: Node[]): void => {
    list.sort((left, right) => {
      const leftKey = `${left.account.code ?? ""}\u0000${left.account.name}`;
      const rightKey = `${right.account.code ?? ""}\u0000${right.account.name}`;
      return leftKey.localeCompare(rightKey);
    });
    for (const node of list) sortNodes(node.children);
  };
  sortNodes(roots);
  const render = (node: Node): Record<string, unknown> => ({
    ...wireAccount(node.account),
    children: node.children.map(render),
  });
  return roots.map(render);
}

function parsePeriodStatus(raw: string | undefined, fallback: string): "soft_closed" | "hard_closed" {
  if (raw === undefined) return fallback as "soft_closed" | "hard_closed";
  const normalized = raw.trim().toLowerCase().replaceAll("_", "-").replaceAll(" ", "-");
  if (normalized === "soft" || normalized === "soft-close" || normalized === "soft-closed" || normalized === "soft_closed") {
    return "soft_closed";
  }
  if (normalized === "hard" || normalized === "hard-close" || normalized === "hard-closed" || normalized === "hard_closed") {
    return "hard_closed";
  }
  throw new CliError("E_CLI_ARGS", `period close mode must be soft_closed or hard_closed`, 2);
}

async function runGlWormPlan(
  name: string,
  flags: Flags,
  ctx: Context,
): Promise<Record<string, unknown>> {
  if (name === "worm.keygen-backup") {
    const outRaw = flagString(flags, "out-dir");
    if (!outRaw) throw new CliError("E_CLI_ARGS", "worm keygen-backup requires --out-dir <offline-dir>", 2);
    const outDir = resolve(outRaw);
    const liveKeyDir = ctx.env.SURE_ACCOUNTING_WORM_KEY_DIR
      ? resolve(ctx.env.SURE_ACCOUNTING_WORM_KEY_DIR)
      : ctx.env.SURE_ACCOUNTING_DATA_DIR
        ? resolve(ctx.env.SURE_ACCOUNTING_DATA_DIR, "worm-keys")
        : resolve("data", "worm-keys");
    if (outDir === liveKeyDir) {
      throw new CliError("E_CLI_ARGS", "worm keygen-backup --out-dir must be an offline directory outside the live WORM key directory", 2);
    }
    const publicKeyPath = resolve(outDir, "backup-public-key.json");
    const secretKeyPath = resolve(outDir, "backup-secret-key.json");
    if (!flagBool(flags, "force") && (existsSync(publicKeyPath) || existsSync(secretKeyPath))) {
      throw new CliError("E_CLI_ARGS", "offline backup key files already exist; pass --force to overwrite", 2);
    }
    return planOnlyEnvelope({
      command: name,
      planPrecision: "deterministic",
      planMechanism: "pure_plan",
      actions: [{ action: "generate_backup_key_pair", target: outDir, summary: "plan offline backup key files without writing" }],
      plan: { outDir, publicKeyPath, secretKeyPath },
    });
  }
  const opened = await openHost(flags, ctx, { dryRun: true });
  try {
    return await opened.driver.withTransaction(async () => {
    await assertCliSession(opened.host, opened.driver, flags, ctx);
    const target = dbTarget(flags, ctx.env);
    const wormSchema = await opened.store.hasWormSchema();
    if (name === "worm.restore") {
      if (flags.positional.length > 1) {
        throw new CliError("E_CLI_ARGS", "worm restore accepts at most one manifest id positional", 2);
      }
      const manifestId = flagString(flags, "manifest-id") ?? flags.positional[0];
      if (!manifestId) throw new CliError("E_CLI_ARGS", "worm restore requires a manifest id", 2);
      const requestedBookId = flagString(flags, "book-id");
      const requestedCompanyId = flagString(flags, "company-id");
      const existingBook = await opened.store.getBook(requestedBookId, requestedCompanyId).catch(() => null);
      const adminCompanyId = existingBook?.companyId ?? requestedCompanyId ?? "default";
      await authorizeGl(opened.host, opened.driver, flags, ctx, "backup:run", adminCompanyId);
      return planOnlyEnvelope({
        command: name,
        planPrecision: "estimated",
        planMechanism: "suppressed_exec",
        actions: [{ action: "restore_worm_epoch", target: manifestId, summary: "plan WORM restore without S3, filesystem or DB side effects" }],
        plan: {
          engine: target.engine,
          manifestId,
          companyId: adminCompanyId,
          bookId: existingBook?.id ?? requestedBookId ?? null,
          wormSchema,
          replay: flagBool(flags, "replay"),
        },
        sideEffectsSuppressed: opened.sideEffects ?? [],
      });
    }
    const wormAction = name === "worm.verify" || name === "worm.export-proof"
      ? "worm:verify"
      : name === "worm.backup"
        ? "backup:run"
        : "worm:configure";
    const { book, companyId } = await resolveAuthorizedBook(opened.host, opened, flags, ctx, wormAction);
    if (name === "worm.sync") {
      await authorizeGl(opened.host, opened.driver, flags, ctx, "worm:configure", companyId);
    }
    if (name === "worm.verify") {
      const modeRaw = flagString(flags, "mode");
      if (modeRaw && modeRaw !== "s3-only" && modeRaw !== "db-vs-s3") {
        throw new CliError("E_CLI_ARGS", "worm verify --mode must be s3-only or db-vs-s3", 2);
      }
    }
    const action =
      name === "worm.sync" ? "flush_worm_outbox"
        : name === "worm.verify" ? "verify_worm_chain"
          : name === "worm.export-proof" ? "export_worm_proof"
            : "backup_worm_epoch";
    return planOnlyEnvelope({
      command: name,
      planPrecision: "estimated",
      planMechanism: name === "worm.verify" || name === "worm.export-proof" ? "pure_plan" : "suppressed_exec",
      actions: [{ action, target: target.path ?? target.engine, summary: "plan WORM operation without S3, filesystem or DB side effects" }],
      plan: {
        engine: target.engine,
        dbExists: target.engine === "postgres" || Boolean(target.path && existsSync(target.path)),
        wormSchema,
        companyId,
        bookId: book.id,
        mode: flagString(flags, "mode") ?? null,
        txGuid: flagString(flags, "tx-guid") ?? null,
        outDir: flagString(flags, "out-dir") ?? null,
        granularity: flagString(flags, "granularity") ?? null,
      },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
    });
  } finally {
    await opened.driver.close();
  }
}

export async function runGlCommand(
  name: string,
  flags: Flags,
  ctx: Context,
): Promise<Record<string, unknown>> {
  const dryRun = flagBool(flags, "dry-run");
  const entry = DRY_RUN_INVENTORY[name];
  if (!dryRun || !entry) return runGlCommandInner(name, flags, ctx, { dryRun: false });
  if (name === "coa.list") {
    const preview = await runGlCommandInner(name, flags, ctx, { dryRun: true });
    return readNoopEnvelope(preview);
  }
  if (entry.dryRunMode === "plan_only") {
    if (name === "gnucash.import") {
      const opened = await openHost(flags, ctx, { dryRun: true });
      try {
        const preview = await opened.driver.withTransaction(async () =>
          runGlCommandInner(name, flags, ctx, { dryRun: true, opened }),
        );
        const previewRecord = (preview ?? {}) as Record<string, unknown>;
        return {
          ...previewRecord,
          ...planOnlyEnvelope({
            command: "gnucash.import",
            planPrecision: "deterministic",
            planMechanism: "pure_plan",
            actions: [{ action: "validate_and_plan_import", target: flagString(flags, "file") ?? "", summary: "validate GnuCash file and compute import counts without mutation" }],
            plan: {
              format: previewRecord.format ?? null,
              transactionsCreated: previewRecord.transactionsCreated ?? 0,
              accounts: Array.isArray(previewRecord.accounts) ? previewRecord.accounts.length : undefined,
              importResult: previewRecord,
            },
            sideEffectsSuppressed: opened.sideEffects ?? [],
          }),
        };
      } finally {
        await opened.driver.close();
      }
    }
    if (name.startsWith("worm.")) return runGlWormPlan(name, flags, ctx);
    if (name === "gnucash.export" || name === "report") {
      const opened = await openHost(flags, ctx, { dryRun: true });
      try {
        const preview = await runGlCommandInner(name, flags, ctx, { dryRun: true, opened });
        const previewRecord = (preview ?? {}) as Record<string, unknown>;
        const isReport = name === "report";
        return planOnlyEnvelope({
          command: name,
          planPrecision: "deterministic",
          planMechanism: "pure_plan",
          actions: [{
            action: isReport ? "generate_report_plan" : "export_gnucash_plan",
            target: String(isReport ? (previewRecord.out ?? previewRecord.reportType ?? "") : (previewRecord.file ?? flagString(flags, "file") ?? "")),
            summary: isReport ? "render report read-only and plan output without writing files" : "validate GnuCash export read-only without writing files",
          }],
          plan: isReport
            ? {
                reportType: previewRecord.reportType,
                format: previewRecord.format,
                out: previewRecord.out ?? null,
                bytes: previewRecord.bytes,
                sha256: previewRecord.sha256,
                rowCount: Array.isArray(previewRecord.rows) ? previewRecord.rows.length : undefined,
              }
            : {
                format: previewRecord.format,
                file: previewRecord.file ?? resolve(flagString(flags, "file") ?? ""),
                counts: previewRecord.counts ?? previewRecord,
              },
          sideEffectsSuppressed: opened.sideEffects ?? [],
        });
      } finally {
        await opened.driver.close();
      }
    }
  }
  if (entry.dryRunMode === "read_noop") {
    const opened = await openHost(flags, ctx, { dryRun: true });
    try {
      const preview = await runGlCommandInner(name, flags, ctx, { dryRun: true, opened });
      return readNoopEnvelope(preview);
    } finally {
      await opened.driver.close();
    }
  }
  const eligibility = assertRollbackTxEligible(entry, currentSchemaSequenceTables());
  const opened = await openHost(flags, ctx, { dryRun: true });
  try {
    const preview = await opened.driver.withTransaction(async () =>
      runGlCommandInner(name, flags, ctx, { dryRun: true, opened }),
    );
    if (eligibility.eligible) {
      return rollbackTxEnvelope({ preview, sideEffectsSuppressed: opened.sideEffects ?? [] });
    }
    return planOnlyEnvelope({
      command: name,
      planPrecision: "estimated",
      planMechanism: "suppressed_exec",
      actions: [{ action: "simulate_mutation", target: name, summary: eligibility.reason ?? "fail-closed plan_only" }],
      plan: { preview },
      sideEffectsSuppressed: opened.sideEffects ?? [],
    });
  } finally {
    await opened.driver.close();
  }
}

async function runGlCommandInner(
  name: string,
  flags: Flags,
  ctx: Context,
  options: { dryRun: boolean; opened?: OpenHost } = { dryRun: false },
): Promise<Record<string, unknown>> {
  if (name === "coa.list") {
    const host = await import("@shing.wong/sure-accounting-host-node");
    const templates = host.listCoaTemplates();
    return { templates, count: templates.length };
  }
  if (name === "worm.keygen-backup") {
    const outRaw = flagString(flags, "out-dir");
    if (!outRaw) throw new CliError("E_CLI_ARGS", "worm keygen-backup requires --out-dir <offline-dir>", 2);
    const outDir = resolve(outRaw);
    const liveKeyDir = ctx.env.SURE_ACCOUNTING_WORM_KEY_DIR
      ? resolve(ctx.env.SURE_ACCOUNTING_WORM_KEY_DIR)
      : ctx.env.SURE_ACCOUNTING_DATA_DIR
        ? resolve(ctx.env.SURE_ACCOUNTING_DATA_DIR, "worm-keys")
        : resolve("data", "worm-keys");
    if (outDir === liveKeyDir) {
      throw new CliError(
        "E_CLI_ARGS",
        "worm keygen-backup --out-dir must be an offline directory outside the live WORM key directory",
        2,
      );
    }
    const publicKeyPath = resolve(outDir, "backup-public-key.json");
    const secretKeyPath = resolve(outDir, "backup-secret-key.json");
    if (!flagBool(flags, "force") && (existsSync(publicKeyPath) || existsSync(secretKeyPath))) {
      throw new CliError("E_CLI_ARGS", "offline backup key files already exist; pass --force to overwrite", 2);
    }
    const lib = await import("@shing.wong/sure-worm");
    const pair = await lib.generateBackupKeyPair();
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const writeAtomic = (path: string, content: unknown): void => {
      const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, `${JSON.stringify(content, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, path);
    };
    writeAtomic(publicKeyPath, pair.publicKey);
    writeAtomic(secretKeyPath, pair.secretKey);
    return {
      outDir,
      publicKeyPath,
      secretKeyPath,
      x25519KeyId: pair.publicKey.x25519.keyId,
      mlKem768KeyId: pair.publicKey.mlKem768.keyId,
    };
  }
  const opened = options.opened ?? await openHost(flags, ctx, { dryRun: options.dryRun });
  try {
    const { host, store } = opened;
    await assertCliSession(host, opened.driver, flags, ctx);

    if (name === "company.list") {
      await assertCliSession(host, opened.driver, flags, ctx);
      const all = await host.listCompanies(opened.driver);
      let visible = all;
      const status = await host.schemaStatus(opened.driver, { profile: "all" });
      const authActive = status.actualTables.includes("users") && status.actualTables.includes("sure_state_sessions");
      if (authActive) {
        const token = readCliSessionToken(ctx);
        if (!token) throw new CliError("E_AUTH_UNAUTHENTICATED", "auth module is active; provide a session token", 3);
        const auth = await host.createAccountingAuth({ driver: opened.driver });
        const session = await auth.getSession(token);
        if (!session) throw new CliError("E_AUTH_UNAUTHENTICATED", "invalid or expired session token", 3);
        if (!auth.isMfaEnabled(session.identity.id)) {
          const requirement = await auth.mfaRequirement(session.identity.id);
          if (requirement.required) {
            throw new CliError("E_MFA_REQUIRED", requirement.reason ?? "MFA enrollment is required by company policy", 3);
          }
        }
        const memberships = await auth.membershipsForUser(session.identity.id);
        const user = await auth.getUser(session.identity.id);
        const memberSet = new Set(memberships.map((entry) => entry.companyId));
        visible = user?.isSystemAdmin ? all : all.filter((entry) => memberSet.has(entry.id));
      }
      return { count: visible.length, companies: visible };
    }
    if (name === "company.create") {
      const auth = await assertCliGlobalAdmin(host, opened.driver, flags, ctx, "creating a company");
      const created = await host.createCompany(opened.driver, {
        ...(flagString(flags, "id") ? { id: flagString(flags, "id")! } : {}),
        ...(flagString(flags, "slug") ? { slug: flagString(flags, "slug")! } : {}),
        ...(flagString(flags, "legal-name") ?? flagString(flags, "name")
          ? { legalName: (flagString(flags, "legal-name") ?? flagString(flags, "name"))! }
          : {}),
        ...(flagString(flags, "base-currency") ? { baseCurrency: flagString(flags, "base-currency")! } : {}),
        ...(flagString(flags, "book-name") ? { bookName: flagString(flags, "book-name")! } : {}),
        ...(flagString(flags, "fiscal-year-start-month")
          ? { fiscalYearStartMonth: Number(flagString(flags, "fiscal-year-start-month")) }
          : {}),
      });
      if (auth) {
        const authService = await host.createAccountingAuth({ driver: opened.driver });
        await authService.assignRole({
          companyId: created.company.id,
          userId: auth.identity.id,
          role: "company_owner",
        }).catch(() => undefined);
      }
      return created as unknown as Record<string, unknown>;
    }

    if (name === "report") {
      if (flags.positional.length > 1) {
        throw new CliError("E_CLI_ARGS", "report accepts at most one report-type positional argument", 2);
      }
      const typeRaw = flagString(flags, "type") ?? flags.positional[0];
      if (!typeRaw) {
        throw new CliError(
          "E_CLI_ARGS",
          "report requires a report type: trial-balance, gl-detail, income-statement, balance-sheet, cash-flow, journal-register or worm-certificate",
          2,
        );
      }
      if (flagString(flags, "type") && flags.positional[0] && flagString(flags, "type") !== flags.positional[0]) {
        throw new CliError("E_CLI_ARGS", "report accepts either a positional type or --type, not both", 2);
      }
      const REPORT_TYPE_ALIASES: Record<string, string> = {
        "trial-balance": "trial-balance",
        trial_balance: "trial-balance",
        trialbalance: "trial-balance",
        "gl-detail": "gl-detail",
        general_ledger: "gl-detail",
        "general-ledger": "gl-detail",
        "income-statement": "income-statement",
        "profit-and-loss": "income-statement",
        "profit-loss": "income-statement",
        pnl: "income-statement",
        "balance-sheet": "balance-sheet",
        "statement-of-financial-position": "balance-sheet",
        "cash-flow": "cash-flow",
        "cash-flow-statement": "cash-flow",
        "journal-register": "journal-register",
        "journal-audit": "journal-register",
        "worm-certificate": "worm-certificate",
        "worm-proof-certificate": "worm-certificate",
        "ar-aging": "ar-aging",
        "ar_aging": "ar-aging",
        "ap-aging": "ap-aging",
        "ap_aging": "ap-aging",
        "vendor-tax": "vendor-tax",
        "vendor-1099": "vendor-tax",
        "budget-variance": "budget-variance",
        "budget_vs_actual": "budget-variance",
        invoice: "invoice",
        "invoice-document": "invoice",
        "invoice_document": "invoice",
      };
      const reportType = REPORT_TYPE_ALIASES[typeRaw.toLowerCase()];
      if (!reportType) {
        throw new CliError(
          "E_CLI_ARGS",
          `unknown report type "${typeRaw}" (expected: trial-balance, gl-detail, income-statement, balance-sheet, cash-flow, journal-register, worm-certificate, ar-aging, ap-aging, vendor-tax, budget-variance)`,
          2,
        );
      }
      const format = (flagString(flags, "format") ?? "html").toLowerCase();
      if (reportType === "invoice") {
        if (format !== "html" && format !== "json") {
          throw new CliError("E_CLI_ARGS", "invoice document --format must be html or json", 2);
        }
      } else if (format !== "html" && format !== "json" && format !== "csv") {
        throw new CliError("E_CLI_ARGS", "--format must be html, json or csv", 2);
      }
      const authorizeReport = async (targetCompanyId: string): Promise<void> => {
        await authorizeGl(host, opened.driver, flags, ctx, "report:read", targetCompanyId);
        if (reportType === "worm-certificate") {
          await authorizeGl(host, opened.driver, flags, ctx, "worm:verify", targetCompanyId);
        }
      };
      const requestedReportCompany = flagString(flags, "company-id");
      if (requestedReportCompany) {
        // Authorize the requested company before book lookup/disclosure.
        await authorizeReport(requestedReportCompany);
      }
      const { book, companyId } = await resolveBook(store, flags);
      if (companyId !== requestedReportCompany) {
        await authorizeReport(companyId);
      }
      const reports = await import("@shing.wong/sure-accounting-reports");
      const statusesRaw = flagString(flags, "statuses") ?? flagString(flags, "status");
      const accountsRaw = flagString(flags, "accounts");
      const accountRaw = flagString(flags, "account");
      const accounts = [
        ...(accountsRaw ? accountsRaw.split(",").map((item) => item.trim()).filter(Boolean) : []),
        ...(accountRaw ? [accountRaw] : []),
      ];
      const currencyArg = flagString(flags, "currency") ?? flagString(flags, "commodity");
      const basisRaw = flagString(flags, "basis");
      if (basisRaw && !["unadjusted", "adjusted", "post-closing"].includes(basisRaw)) {
        throw new CliError("E_CLI_ARGS", "--basis must be unadjusted, adjusted or post-closing", 2);
      }
      const options: Record<string, unknown> = {};
      if (currencyArg) options.currency = currencyArg;
      if (flagString(flags, "as-of")) options.asOf = flagString(flags, "as-of");
      const fromFlag = flagString(flags, "from") ?? flagString(flags, "from-date");
      const toFlag = flagString(flags, "to") ?? flagString(flags, "to-date");
      if (fromFlag) options.fromDate = fromFlag;
      if (toFlag) options.toDate = toFlag;
      if (flagString(flags, "period")) options.period = flagString(flags, "period");
      if (basisRaw) options.basis = basisRaw;
      if (flags.values.has("comparative")) options.comparative = flagBool(flags, "comparative");
      if (flagString(flags, "comparative-as-of")) options.comparativeAsOf = flagString(flags, "comparative-as-of");
      if (flagString(flags, "comparative-from")) options.comparativeFromDate = flagString(flags, "comparative-from");
      if (flagString(flags, "comparative-to")) options.comparativeToDate = flagString(flags, "comparative-to");
      if (flagString(flags, "fiscal-year-start")) options.fiscalYearStart = flagString(flags, "fiscal-year-start");
      if (flags.values.has("include-zero")) options.includeZero = flagBool(flags, "include-zero");
      if (flags.values.has("include-pending")) options.includePending = flagBool(flags, "include-pending");
      if (accounts.length === 1) options.account = accounts[0];
      if (accounts.length > 1) options.accounts = accounts;
      if (statusesRaw) options.statuses = statusesRaw.split(",").map((item) => item.trim()).filter(Boolean);
      if (flagString(flags, "generated-at")) options.generatedAt = flagString(flags, "generated-at");
      if (flagString(flags, "title")) options.title = flagString(flags, "title");
      if (flagString(flags, "budget-id")) options.budgetId = flagString(flags, "budget-id");
      if (flagString(flags, "year") !== undefined) {
        const yearRaw = flagString(flags, "year")!;
        if (!/^\d{4}$/.test(yearRaw.trim())) throw new CliError("E_CLI_ARGS", "--year must be a four-digit year", 2);
        options.year = Number(yearRaw.trim());
      }
      if (reportType === "worm-certificate") {
        options.wormVerify = (target: { companyId: string; bookId: string }) =>
          store.wormVerify(target, { mode: "db-vs-s3" });
      }
      const artifact = reportType === "invoice"
        ? await reports.generateInvoiceDocument({
            driver: opened.driver,
            scope: { companyId, bookId: book.id },
            invoiceId: flagString(flags, "invoice-id") ?? flagString(flags, "id") ?? "",
            format,
            ...(flagString(flags, "generated-at") ? { generatedAt: flagString(flags, "generated-at")! } : {}),
            ...(flagString(flags, "title") ? { title: flagString(flags, "title")! } : {}),
          })
        : await reports.generateReport({
            type: reportType,
            driver: opened.driver,
            scope: { companyId, bookId: book.id },
            options,
            format,
          });
      const outRaw = flagString(flags, "out");
      const dryRunReport = flagBool(flags, "dry-run");
      if (outRaw) {
        const outPath = resolve(outRaw);
        try {
          const stat = lstatSync(outPath);
          if (stat.isSymbolicLink()) {
            throw new CliError("E_CLI_ARGS", "report --out path must not be a symbolic link", 2);
          }
          if (stat.isDirectory()) {
            throw new CliError("E_CLI_ARGS", "report --out path must be a file, not a directory", 2);
          }
        } catch (error) {
          if (error instanceof CliError) throw error;
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const target = dbTarget(flags, ctx.env);
        if (target.path) {
          const dbLexical = resolve(target.path);
          const dbReal = existsSync(dbLexical) ? realpathSync(dbLexical) : dbLexical;
          const outDir = dirname(outPath);
          const outDirReal = existsSync(outDir) ? realpathSync(outDir) : outDir;
          const outReal = existsSync(outPath) ? realpathSync(outPath) : join(outDirReal, basename(outPath));
          const protectedPaths = new Set<string>();
          for (const dbPath of [dbLexical, dbReal]) {
            protectedPaths.add(dbPath);
            protectedPaths.add(`${dbPath}-wal`);
            protectedPaths.add(`${dbPath}-shm`);
            protectedPaths.add(`${dbPath}-journal`);
          }
          if (protectedPaths.has(outPath) || protectedPaths.has(outReal)) {
            throw new CliError("E_CLI_ARGS", "report --out path must not overwrite the active database", 2);
          }
        }
        const outDir = dirname(outPath);
        if (!dryRunReport) {
          mkdirSync(outDir, { recursive: true });
          const tmpPath = join(
            outDir,
            `.${basename(outPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
          );
          try {
            writeFileSync(tmpPath, artifact.content, { encoding: "utf8", mode: 0o600 });
            renameSync(tmpPath, outPath);
          } catch (error) {
            try {
              unlinkSync(tmpPath);
            } catch {
              // temp file was never created or already renamed
            }
            throw error;
          }
        }
        return {
          reportType: artifact.reportType,
          format: artifact.format,
          out: outPath,
          bytes: Buffer.byteLength(artifact.content, "utf8"),
          sha256: artifact.contentSha256,
          htmlSha256: artifact.htmlSha256,
          sheetCount: artifact.sheetCount,
          guards: artifact.guards,
          guardCount: artifact.guards.length,
          guardStatus: artifact.guardStatus,
          generatedAt: artifact.generatedAt,
          scope: artifact.scope,
          currency: artifact.currency,
        };
      }
      return {
        reportType: artifact.reportType,
        format: artifact.format,
        content: artifact.content,
        bytes: Buffer.byteLength(artifact.content, "utf8"),
        sha256: artifact.contentSha256,
        htmlSha256: artifact.htmlSha256,
        sheetCount: artifact.sheetCount,
        guards: artifact.guards,
        guardCount: artifact.guards.length,
        guardStatus: artifact.guardStatus,
        generatedAt: artifact.generatedAt,
        scope: artifact.scope,
        currency: artifact.currency,
        ...(reportType === "invoice"
          ? {}
          : {
              columns: (artifact as import("@shing.wong/sure-accounting-reports").ReportArtifact).columns,
              rows: (artifact as import("@shing.wong/sure-accounting-reports").ReportArtifact).rows,
              totals: (artifact as import("@shing.wong/sure-accounting-reports").ReportArtifact).totals,
              exactTotals: (artifact as import("@shing.wong/sure-accounting-reports").ReportArtifact).exactTotals,
            }),
      };
    }

    if (name.startsWith("worm.")) {
      if (name === "worm.restore") {
        if (flags.positional.length > 1) {
          throw new CliError("E_CLI_ARGS", "worm restore accepts at most one manifest id positional", 2);
        }
        const manifestId = flagString(flags, "manifest-id") ?? flags.positional[0];
        if (!manifestId) throw new CliError("E_CLI_ARGS", "worm restore requires a manifest id", 2);
        const requestedBookId = flagString(flags, "book-id");
        const requestedCompanyId = flagString(flags, "company-id");
        const existingBook = await store
          .getBook(requestedBookId, requestedCompanyId)
          .catch(() => null);
        const adminCompanyId = existingBook?.companyId ?? requestedCompanyId ?? "default";
        await authorizeGl(host, opened.driver, flags, ctx, "backup:run", adminCompanyId);
        const result = await store.wormRestore({
          manifestId,
          replay: flagBool(flags, "replay"),
          ...(requestedCompanyId ? { companyId: requestedCompanyId } : {}),
          ...(requestedBookId ? { bookId: requestedBookId } : {}),
          secretKeyPath: flagString(flags, "backup-secret-key") ?? null,
          verifyKeyPath: flagString(flags, "verify-key") ?? null,
        });
        return result;
      }
      const wormAction = name === "worm.status" || name === "worm.verify" || name === "worm.export-proof"
        ? "worm:verify"
        : name === "worm.backup"
          ? "backup:run"
          : "worm:configure";
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, wormAction);
      if (name === "worm.status") {
        return await store.wormStatus({ companyId, bookId: book.id });
      }
      if (name === "worm.sync") {
        await authorizeGl(host, opened.driver, flags, ctx, "worm:configure", companyId);
        return await store.wormSync({ companyId, bookId: book.id });
      }
      if (name === "worm.verify") {
        await authorizeGl(host, opened.driver, flags, ctx, "worm:verify", companyId);
        const modeRaw = flagString(flags, "mode");
        if (modeRaw && modeRaw !== "s3-only" && modeRaw !== "db-vs-s3") {
          throw new CliError("E_CLI_ARGS", "worm verify --mode must be s3-only or db-vs-s3", 2);
        }
        return await store.wormVerify(
          { companyId, bookId: book.id },
          {
            ...(modeRaw ? { mode: modeRaw as "s3-only" | "db-vs-s3" } : {}),
            s3Only: flagBool(flags, "s3-only"),
            full: flagBool(flags, "full"),
            ...(flags.values.has("check-retention")
              ? { checkRetention: flagBool(flags, "check-retention") }
              : {}),
            ...(flags.values.has("check-last-modified")
              ? { checkLastModified: flagBool(flags, "check-last-modified") }
              : {}),
          },
        );
      }
      if (name === "worm.export-proof") {
        if (flags.positional.length > 1) {
          throw new CliError("E_CLI_ARGS", "worm export-proof accepts at most one transaction id positional", 2);
        }
        await authorizeGl(host, opened.driver, flags, ctx, "worm:verify", companyId);
        const txGuid = flagString(flags, "tx-guid") ?? flagString(flags, "id") ?? flags.positional[0];
        if (!txGuid) throw new CliError("E_CLI_ARGS", "worm export-proof requires a transaction id", 2);
        return await store.wormExportProof({ companyId, bookId: book.id }, txGuid);
      }
      if (name === "worm.backup") {
        await authorizeGl(host, opened.driver, flags, ctx, "backup:run", companyId);
        if (flags.positional.length > 1) {
          throw new CliError("E_CLI_ARGS", "worm backup accepts at most one mode positional", 2);
        }
        const modeRawRaw = (flags.positional[0] ?? flagString(flags, "mode") ?? "incremental").toLowerCase();
        const modeRaw =
          modeRawRaw === "full" || modeRawRaw === "baseline"
            ? "full"
            : modeRawRaw === "incremental"
              ? "incremental"
              : null;
        if (!modeRaw) throw new CliError("E_CLI_ARGS", "worm backup mode must be full or incremental", 2);
        const granularityRaw = (flagString(flags, "granularity") ?? flagString(flags, "epoch"))?.toLowerCase();
        if (granularityRaw && granularityRaw !== "monthly" && granularityRaw !== "weekly") {
          throw new CliError("E_CLI_ARGS", "worm backup granularity must be monthly or weekly", 2);
        }
        const retentionRaw = flagString(flags, "retention-days");
        let retentionDays: number | undefined;
        if (retentionRaw !== undefined) {
          if (!/^\d+$/.test(retentionRaw.trim())) {
            throw new CliError("E_CLI_ARGS", "--retention-days must be an integer between 1 and 36500", 2);
          }
          retentionDays = Number(retentionRaw.trim());
          if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 36500) {
            throw new CliError("E_CLI_ARGS", "--retention-days must be an integer between 1 and 36500", 2);
          }
        }
        const chunkRaw = flagString(flags, "chunk-size");
        let chunkSize: number | undefined;
        if (chunkRaw !== undefined) {
          if (!/^\d+$/.test(chunkRaw.trim())) {
            throw new CliError("E_CLI_ARGS", "--chunk-size must be an integer between 65536 and 67108864", 2);
          }
          chunkSize = Number(chunkRaw.trim());
          if (!Number.isInteger(chunkSize) || chunkSize < 65536 || chunkSize > 64 * 1024 * 1024) {
            throw new CliError("E_CLI_ARGS", "--chunk-size must be an integer between 65536 and 67108864", 2);
          }
        }
        const backupIdRaw = flagString(flags, "backup-id");
        if (backupIdRaw !== undefined) {
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(backupIdRaw.trim()) || backupIdRaw.includes("..")) {
            throw new CliError("E_CLI_ARGS", "--backup-id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", 2);
          }
        }
        const dateRaw = flagString(flags, "date");
        if (dateRaw !== undefined && Number.isNaN(Date.parse(dateRaw))) {
          throw new CliError("E_CLI_ARGS", "--date must be a valid ISO date", 2);
        }
        const lockModeRaw = flagString(flags, "lock-mode");
        if (lockModeRaw && lockModeRaw !== "COMPLIANCE" && lockModeRaw !== "GOVERNANCE") {
          throw new CliError("E_CLI_ARGS", "--lock-mode must be COMPLIANCE or GOVERNANCE", 2);
        }
        return await store.wormBackup({
          companyId,
          bookId: book.id,
          mode: modeRaw,
          ...(granularityRaw ? { granularity: granularityRaw as "monthly" | "weekly" } : {}),
          ...(flagString(flags, "date") ? { date: flagString(flags, "date")! } : {}),
          ...(retentionDays !== undefined ? { retentionDays } : {}),
          ...(chunkSize !== undefined ? { chunkSize } : {}),
          ...(flagString(flags, "backup-id") ? { backupId: flagString(flags, "backup-id")! } : {}),
          ...(lockModeRaw ? { lockMode: lockModeRaw as "COMPLIANCE" | "GOVERNANCE" } : {}),
        });
      }
    }

    if (name === "coa.apply") {
      if (flags.positional.length > 1) {
        throw new CliError("E_CLI_ARGS", "coa apply accepts at most one template positional", 2);
      }
      const templateId = flagString(flags, "template") ?? flags.positional[0];
      if (!templateId) throw new CliError("E_CLI_ARGS", "coa apply requires a template id", 2);
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "coa:apply");
      const result = await host.applyCoaTemplate(store, templateId, {
        bookId: book.id,
        companyId,
      });
      return result as unknown as Record<string, unknown>;
    }

    if (name === "account.add") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "account:manage");
      const accountName = flagString(flags, "name");
      const accountType = flagString(flags, "type");
      if (!accountName) throw new CliError("E_CLI_ARGS", "account add requires --name", 2);
      if (!accountType) throw new CliError("E_CLI_ARGS", "account add requires --type", 2);
      const commodity = await resolveCurrency(store, flags, companyId);
      let parentId: string | null = null;
      const parentRaw = flagString(flags, "parent");
      if (parentRaw) {
        parentId = (await resolveAccountOrThrow(store, book.id, parentRaw, companyId)).id;
      }
      const scuRaw = flagString(flags, "scu");
      const normalBalance = flagString(flags, "normal-balance");
      const created = await store.createAccount({
        companyId,
        bookId: book.id,
        code: flagString(flags, "code") ?? null,
        name: accountName,
        accountType,
        commodityId: commodity.id,
        commodityScu: scuRaw !== undefined ? parseExactScalar(scuRaw, "--scu") : commodity.fraction,
        nonStdScu: flagBool(flags, "non-std-scu"),
        parentId,
        description: flagString(flags, "description") ?? null,
        hidden: flagBool(flags, "hidden"),
        placeholder: flagBool(flags, "placeholder"),
        ...(normalBalance !== undefined ? { normalBalance } : {}),
      });
      return { account: wireAccount(created) };
    }

    if (name === "account.list") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "account:read");
      const accounts = await store.listAccounts(book.id, {
        companyId,
        includeArchived: flagBool(flags, "include-archived"),
        ...(flagString(flags, "type") ? { accountType: flagString(flags, "type")! } : {}),
        ...(flagString(flags, "code") ? { code: flagString(flags, "code")! } : {}),
      });
      return {
        bookId: book.id,
        count: accounts.length,
        accounts: accounts.map(wireAccount),
      };
    }

    if (name === "account.tree") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "account:read");
      const accounts = await store.listAccounts(book.id, {
        companyId,
        includeArchived: flagBool(flags, "include-archived"),
      });
      const tree = buildAccountTree(accounts);
      return { bookId: book.id, count: accounts.length, tree };
    }

    if (name === "account.update") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "account:manage");
      const selector = flagString(flags, "account") ?? flagString(flags, "id");
      if (!selector) throw new CliError("E_CLI_ARGS", "account update requires --id or --account", 2);
      const existing = await resolveAccountOrThrow(store, book.id, selector, companyId);
      const updates: import("@shing.wong/sure-accounting-host-node").UpdateAccountInput = {
        id: existing.id,
        companyId,
        bookId: book.id,
      };
      if (flagString(flags, "code") !== undefined) updates.code = flagString(flags, "code") ?? null;
      if (flagString(flags, "name") !== undefined) updates.name = flagString(flags, "name")!;
      if (flagString(flags, "type") !== undefined) updates.accountType = flagString(flags, "type")!;
      if (flagString(flags, "description") !== undefined) {
        updates.description = flagString(flags, "description") ?? null;
      }
      if (flagString(flags, "normal-balance") !== undefined) {
        updates.normalBalance = flagString(flags, "normal-balance")!;
      }
      if (flags.values.has("hidden")) updates.hidden = flagBool(flags, "hidden");
      if (flags.values.has("placeholder")) updates.placeholder = flagBool(flags, "placeholder");
      if (flagString(flags, "parent") !== undefined) {
        const parentRaw = flagString(flags, "parent") ?? "";
        if (parentRaw === "" || parentRaw === "none" || parentRaw === "null") {
          updates.parentId = null;
        } else {
          updates.parentId = (await resolveAccountOrThrow(store, book.id, parentRaw, companyId)).id;
        }
      }
      const expectedVersion = parsePositiveInt(
        flagString(flags, "expected-version"),
        "--expected-version",
      );
      if (expectedVersion !== undefined) updates.expectedVersion = expectedVersion;
      const updated = await store.updateAccount(updates);
      return { account: wireAccount(updated) };
    }

    if (name === "account.archive") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "account:manage");
      const selector = flagString(flags, "account") ?? flagString(flags, "id");
      if (!selector) throw new CliError("E_CLI_ARGS", "account archive requires --id or --account", 2);
      const existing = await resolveAccountOrThrow(store, book.id, selector, companyId);
      const expectedVersion = parsePositiveInt(
        flagString(flags, "expected-version"),
        "--expected-version",
      );
      const archived = await store.archiveAccount(existing.id, {
        companyId,
        bookId: book.id,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      return { account: wireAccount(archived) };
    }

    if (name === "journal.draft") {
      const { book, companyId, auth } = await resolveAuthorizedBook(host, opened, flags, ctx, "journal:draft");
      const currency = await resolveCurrency(store, flags, companyId);
      const splits = await parseSplits(store, flags, book.id, companyId);
      const attachments = parseAttachments(flags);
      const postDate = flagString(flags, "post-date") ?? flagString(flags, "date") ?? new Date().toISOString().slice(0, 10);
      const id = flagString(flags, "id");
      const idempotencyKey = flagString(flags, "idempotency-key") ?? null;
      const created = await store.createTransaction({
        ...(id ? { id } : {}),
        companyId,
        bookId: book.id,
        currencyId: currency.id,
        postDate,
        description: flagString(flags, "description") ?? null,
        num: flagString(flags, "num") ?? null,
        status: "draft",
        idempotencyKey,
        createdBy: auth ? auth.identity.id : flagString(flags, "created-by") ?? null,
        ...(attachments !== undefined ? { attachments } : {}),
        splits,
      });
      return { transaction: wireTransaction(created) };
    }

    if (name === "journal.update") {
      const { book, companyId, auth } = await resolveAuthorizedBook(host, opened, flags, ctx, "journal:draft");
      const id = flagString(flags, "id");
      if (!id) throw new CliError("E_CLI_ARGS", "journal update requires --id", 2);
      const tx = await store.getTransaction(id, { companyId, bookId: book.id });
      if (!tx || tx.bookId !== book.id) {
        throw new CliError("E_TX_NOT_FOUND", `transaction "${id}" does not exist in the active book`, 1);
      }
      const updates: import("@shing.wong/sure-accounting-host-node").UpdateDraftInput = {};
      if (flagString(flags, "description") !== undefined) updates.description = flagString(flags, "description") ?? null;
      if (flagString(flags, "num") !== undefined) updates.num = flagString(flags, "num") ?? null;
      const postDate = flagString(flags, "post-date") ?? flagString(flags, "date");
      if (postDate !== undefined) updates.postDate = postDate;
      const currencyRef = flagString(flags, "currency") ?? flagString(flags, "commodity");
      if (currencyRef) {
        const currency = await store.getCommodity(currencyRef, companyId);
        if (!currency) throw new CliError("E_COMPANY_NOT_FOUND", `currency "${currencyRef}" does not exist`, 1);
        updates.currencyId = currency.id;
      }
      if (flagString(flags, "idempotency-key") !== undefined) updates.idempotencyKey = flagString(flags, "idempotency-key") ?? null;
      const attachments = parseAttachments(flags);
      if (attachments !== undefined) updates.attachments = attachments;
      if (flags.structured.has("splits") || flagString(flags, "splits") !== undefined) {
        updates.splits = await parseSplits(store, flags, book.id, companyId);
      }
      const expectedVersion = parsePositiveInt(flagString(flags, "expected-version"), "--expected-version");
      if (expectedVersion !== undefined) updates.expectedVersion = expectedVersion;
      updates.actor = auth ? auth.identity.id : flagString(flags, "actor") ?? null;
      Object.assign(updates, authRoleOptions(auth, flags));
      const updated = await store.updateDraft(tx.id, updates, { companyId, bookId: book.id });
      return { transaction: wireTransaction(updated) };
    }

    if (name === "journal.approve") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "journal:approve", { creatorId: "__pending_creator__" });
      const id = flagString(flags, "id");
      if (!id) throw new CliError("E_CLI_ARGS", "journal approve requires --id", 2);
      const tx = await store.getTransaction(id, { companyId, bookId: book.id });
      if (!tx || tx.bookId !== book.id) {
        throw new CliError("E_TX_NOT_FOUND", `transaction "${id}" does not exist in the active book`, 1);
      }
      const auth = await authorizeGl(
        host,
        opened.driver,
        flags,
        ctx,
        "journal:approve",
        companyId,
        { creatorId: tx.createdBy },
      );
      const expectedVersion = parsePositiveInt(
        flagString(flags, "expected-version"),
        "--expected-version",
      );
      const approved = await store.approveTransaction(id, {
        approvedBy: auth ? auth.identity.id : flagString(flags, "approved-by") ?? null,
        ...authRoleOptions(auth, flags),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        companyId,
        bookId: book.id,
      });
      return { transaction: wireTransaction(approved) };
    }

    if (name === "journal.post") {
      const postIdFlag = flagString(flags, "id");
      const { book, companyId } = await resolveAuthorizedBook(
        host,
        opened,
        flags,
        ctx,
        "journal:post",
        postIdFlag ? { creatorId: "__pending_creator__" } : {},
      );
      const id = postIdFlag;
      const hasSplits =
        flags.structured.has("splits") || flagString(flags, "splits") !== undefined;
      if (id && hasSplits) {
        throw new CliError("E_CLI_ARGS", "journal post accepts either --id or inline --splits, not both", 2);
      }
      if (id) {
        if (parseAttachments(flags) !== undefined) {
          throw new CliError("E_CLI_ARGS", "journal post --id cannot change attachments; set them when drafting or post inline", 2);
        }
        const tx = await store.getTransaction(id, { companyId, bookId: book.id });
        if (!tx || tx.bookId !== book.id) {
          throw new CliError("E_TX_NOT_FOUND", `transaction "${id}" does not exist in the active book`, 1);
        }
        const auth = await authorizeGl(
          host,
          opened.driver,
          flags,
          ctx,
          "journal:post",
          companyId,
          { creatorId: tx.createdBy },
        );
        const expectedVersion = parsePositiveInt(
          flagString(flags, "expected-version"),
          "--expected-version",
        );
        const posted = await store.postTransaction(id, {
          postedBy: auth ? auth.identity.id : flagString(flags, "posted-by") ?? null,
          ...(auth ? {} : { approvedBy: flagString(flags, "approved-by") ?? null }),
          ...authRoleOptions(auth, flags),
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          companyId,
          bookId: book.id,
        });
        return { transaction: wireTransaction(posted) };
      }
      const auth = await authorizeGl(host, opened.driver, flags, ctx, "journal:post", companyId);
      const currency = await resolveCurrency(store, flags, companyId);
      const splits = await parseSplits(store, flags, book.id, companyId);
      const attachments = parseAttachments(flags);
      const postDate = flagString(flags, "post-date") ?? flagString(flags, "date") ?? new Date().toISOString().slice(0, 10);
      const actorId = auth ? auth.identity.id : null;
      const created = await store.createTransaction({
        companyId,
        bookId: book.id,
        currencyId: currency.id,
        postDate,
        description: flagString(flags, "description") ?? null,
        num: flagString(flags, "num") ?? null,
        status: "posted",
        idempotencyKey: flagString(flags, "idempotency-key") ?? null,
        createdBy: auth ? actorId : flagString(flags, "created-by") ?? null,
        approvedBy: auth ? actorId : flagString(flags, "approved-by") ?? null,
        postedBy: auth ? actorId : flagString(flags, "posted-by") ?? null,
        ...(attachments !== undefined ? { attachments } : {}),
        ...authRoleOptions(auth, flags),
        splits,
      });
      return { transaction: wireTransaction(created) };
    }

    if (name === "journal.reverse") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "journal:post", { creatorId: "__pending_creator__" });
      const id = flagString(flags, "id");
      if (!id) throw new CliError("E_CLI_ARGS", "journal reverse requires --id", 2);
      const original = await store.getTransaction(id, { companyId, bookId: book.id });
      if (!original || original.bookId !== book.id) {
        throw new CliError("E_TX_NOT_FOUND", `transaction "${id}" does not exist in the active book`, 1);
      }
      const auth = await authorizeGl(
        host,
        opened.driver,
        flags,
        ctx,
        "journal:post",
        companyId,
        { creatorId: original.createdBy },
      );
      const postDate = flagString(flags, "post-date") ?? flagString(flags, "date");
      const description = flagString(flags, "description");
      const num = flagString(flags, "num");
      const reversal = await store.reverseTransaction(id, {
        ...(postDate !== undefined ? { postDate } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(num !== undefined ? { num } : {}),
        idempotencyKey: flagString(flags, "idempotency-key") ?? null,
        createdBy: auth ? auth.identity.id : flagString(flags, "created-by") ?? null,
        postedBy: auth ? auth.identity.id : flagString(flags, "posted-by") ?? null,
        ...authRoleOptions(auth, flags),
        companyId,
        bookId: book.id,
      });
      return { transaction: wireTransaction(reversal) };
    }

    if (name === "journal.void") {
      const { book, companyId, auth } = await resolveAuthorizedBook(host, opened, flags, ctx, "journal:draft");
      const id = flagString(flags, "id");
      if (!id) throw new CliError("E_CLI_ARGS", "journal void requires --id", 2);
      const tx = await store.getTransaction(id, { companyId, bookId: book.id });
      if (!tx || tx.bookId !== book.id) {
        throw new CliError("E_TX_NOT_FOUND", `transaction "${id}" does not exist in the active book`, 1);
      }
      const expectedVersion = parsePositiveInt(
        flagString(flags, "expected-version"),
        "--expected-version",
      );
      const voided = await store.voidTransaction(id, {
        actor: auth ? auth.identity.id : flagString(flags, "actor") ?? null,
        ...authRoleOptions(auth, flags),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        companyId,
        bookId: book.id,
      });
      return { transaction: wireTransaction(voided) };
    }

    if (name === "journal.get") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "journal:read");
      const id = flagString(flags, "id");
      if (!id) throw new CliError("E_CLI_ARGS", "journal get requires --id", 2);
      const tx = await store.getTransaction(id, { companyId, bookId: book.id });
      if (!tx || tx.bookId !== book.id) {
        throw new CliError("E_TX_NOT_FOUND", `transaction "${id}" does not exist in the active book`, 1);
      }
      return { transaction: wireTransaction(tx) };
    }

    if (name === "journal.list") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "journal:read");
      const statusRaw = flagString(flags, "status");
      const limit = parsePositiveInt(flagString(flags, "limit"), "--limit");
      const accountRef = flagString(flags, "account");
      let accountId: string | undefined;
      if (accountRef) {
        accountId = (await resolveAccountOrThrow(store, book.id, accountRef, companyId)).id;
      }
      const cursor = flagString(flags, "cursor");
      const transactions = await store.listTransactions(book.id, {
        companyId,
        ...(statusRaw
          ? { statuses: statusRaw.split(",").map((item) => item.trim()).filter(Boolean) }
          : {}),
        ...(flagString(flags, "from") ?? flagString(flags, "from-date")
          ? { fromDate: (flagString(flags, "from") ?? flagString(flags, "from-date"))! }
          : {}),
        ...(flagString(flags, "to") ?? flagString(flags, "to-date")
          ? { toDate: (flagString(flags, "to") ?? flagString(flags, "to-date"))! }
          : {}),
        ...(accountId ? { accountId } : {}),
        ...(flagString(flags, "currency") ? { currencyId: flagString(flags, "currency")! } : {}),
        ...(flagString(flags, "q") ? { q: flagString(flags, "q")! } : {}),
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      let nextCursor: string | undefined;
      if (limit !== undefined && transactions.length === limit) {
        let offset = 0;
        if (cursor) {
          const decoded = Buffer.from(cursor, "base64url").toString("utf8");
          const match = /^o:(\d+)$/.exec(decoded);
          if (match) offset = Number(match[1]);
        }
        nextCursor = Buffer.from(`o:${offset + transactions.length}`, "utf8").toString("base64url");
      }
      return {
        bookId: book.id,
        count: transactions.length,
        ...(nextCursor ? { nextCursor } : {}),
        transactions: transactions.map(wireTransaction),
      };
    }

    if (name === "register") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "report:read");
      if (flags.positional.length > 1) {
        throw new CliError("E_CLI_ARGS", "register accepts at most one account positional", 2);
      }
      const accountRef = flagString(flags, "account") ?? flags.positional[0];
      if (!accountRef) throw new CliError("E_CLI_ARGS", "register requires an account id or code", 2);
      const statusRaw = flagString(flags, "statuses");
      const report = await store.getRegister({
        bookId: book.id,
        companyId,
        account: accountRef,
        ...(statusRaw
          ? { statuses: statusRaw.split(",").map((item) => item.trim()).filter(Boolean) }
          : {}),
        ...(flagString(flags, "from") ? { fromDate: flagString(flags, "from")! } : {}),
        ...(flagString(flags, "to") ? { toDate: flagString(flags, "to")! } : {}),
        ...(flagString(flags, "reconcile") ? { reconcileState: flagString(flags, "reconcile")! } : {}),
      });
      return {
        account: wireAccount(report.account),
        fromDate: report.fromDate,
        toDate: report.toDate,
        reconcileState: report.reconcileState,
        openingBalance: wireRational(report.openingBalance),
        closingBalance: wireRational(report.closingBalance),
        count: report.entries.length,
        entries: report.entries.map((entry) => ({
          splitId: entry.splitId,
          txId: entry.txId,
          accountId: entry.accountId,
          postDate: entry.postDate,
          description: entry.description,
          num: entry.num,
          txStatus: entry.txStatus,
          memo: entry.memo,
          action: entry.action,
          reconcileState: entry.reconcileState,
          value: wireRational(entry.value),
          quantity: wireRational(entry.quantity),
          runningBalance: wireRational(entry.runningBalance),
        })),
      };
    }

    if (name === "trial-balance") {
      const { book, companyId } = await resolveAuthorizedBook(host, opened, flags, ctx, "report:read");
      const statusRaw = flagString(flags, "statuses");
      const statuses = statusRaw
        ? statusRaw.split(",").map((item) => item.trim()).filter(Boolean)
        : flagBool(flags, "include-pending")
          ? ["posted", "posting_pending_worm"]
          : ["posted"];
      let currencyId: string | undefined;
      const currencyRaw = flagString(flags, "currency") ?? flagString(flags, "commodity");
      if (currencyRaw) {
        const commodity = await store.getCommodity(currencyRaw, companyId);
        if (!commodity) {
          throw new CliError(
            "E_COMPANY_NOT_FOUND",
            `commodity "${currencyRaw}" does not exist in company "${companyId}"`,
            1,
          );
        }
        currencyId = commodity.id;
      }
      const report = await store.trialBalanceReport({
        bookId: book.id,
        companyId,
        ...(currencyId ? { currencyId } : {}),
        asOf: flagString(flags, "as-of") ?? null,
        statuses,
        includeZero: flagBool(flags, "include-zero"),
      });
      return {
        bookId: report.bookId,
        asOf: report.asOf,
        statuses: report.statuses,
        accounts: report.accounts.map((account) => ({
          accountId: account.accountId,
          code: account.code,
          name: account.name,
          accountType: account.accountType,
          normalBalance: account.normalBalance,
          currencyId: account.currencyId,
          balance: wireRational(account.value),
          debit: wireRational(account.debit),
          credit: wireRational(account.credit),
        })),
        count: report.accounts.length,
        total: wireRational(report.total),
        totalDebit: wireRational(report.totalDebit),
        totalCredit: wireRational(report.totalCredit),
        difference: wireRational(report.difference),
        balanced: report.balanced,
      };
    }

    if (name === "period.list") {
      const { book } = await resolveAuthorizedBook(host, opened, flags, ctx, "period:read");
      const periods = await store.listPeriods(book.id);
      return { bookId: book.id, count: periods.length, periods: periods.map(wirePeriod) };
    }

    if (name === "period.open") {
      const periodName = flagString(flags, "name");
      const startDate = flagString(flags, "start");
      const endDate = flagString(flags, "end");
      if (!periodName) throw new CliError("E_CLI_ARGS", "period open requires --name", 2);
      if (!startDate) throw new CliError("E_CLI_ARGS", "period open requires --start", 2);
      if (!endDate) throw new CliError("E_CLI_ARGS", "period open requires --end", 2);
      const id = flagString(flags, "id");
      const reopen = flagBool(flags, "reopen");
      const { book, companyId, auth } = await resolveAuthorizedBook(
        host,
        opened,
        flags,
        ctx,
        reopen ? "period:reopen" : "period:open",
      );
      const expectedVersion = parsePositiveInt(
        flagString(flags, "expected-version"),
        "--expected-version",
      );
      const openedPeriod = await store.openPeriod({
        ...(id ? { id } : {}),
        companyId,
        bookId: book.id,
        name: periodName,
        startDate,
        endDate,
        reopen,
        actor: auth ? auth.identity.id : flagString(flags, "actor") ?? null,
        ...authRoleOptions(auth, flags),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      const { created, ...period } = openedPeriod;
      return { period: wirePeriod(period as import("@shing.wong/sure-accounting-host-node").PeriodRecord), created };
    }

    if (name === "period.close" || name === "period.soft-close" || name === "period.hard-close") {
      const status =
        name === "period.soft-close"
          ? "soft_closed"
          : name === "period.hard-close"
            ? "hard_closed"
            : parsePeriodStatus(flagString(flags, "mode") ?? flagString(flags, "status"), "hard_closed");
      if (flags.positional.length > 1) {
        throw new CliError("E_CLI_ARGS", "period close accepts at most one period name positional", 2);
      }
      const periodId = flagString(flags, "id") ?? flagString(flags, "period");
      const nameArg = flagString(flags, "name") ?? flags.positional[0];
      const date = flagString(flags, "date");
      if (!periodId && !nameArg && !date) {
        throw new CliError("E_CLI_ARGS", "period close requires --id, --name, --date or a period positional", 2);
      }
      const { book, companyId, auth } = await resolveAuthorizedBook(
        host,
        opened,
        flags,
        ctx,
        status === "soft_closed" ? "period:soft-close" : "period:hard-close",
      );
      const expectedVersion = parsePositiveInt(
        flagString(flags, "expected-version"),
        "--expected-version",
      );
      const closed = await store.closePeriod({
        companyId,
        bookId: book.id,
        ...(periodId ? { periodId } : {}),
        ...(nameArg ? { name: nameArg } : {}),
        ...(date ? { date } : {}),
        status,
        actor: auth ? auth.identity.id : flagString(flags, "actor") ?? null,
        ...authRoleOptions(auth, flags),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      return { period: wirePeriod(closed) };
    }

    if (name === "period.year-end-close") {
      if (flags.positional.length > 1) {
        throw new CliError("E_CLI_ARGS", "period year-end-close accepts at most one period name positional", 2);
      }
      const periodId = flagString(flags, "id") ?? flagString(flags, "period");
      const nameArg = flagString(flags, "name") ?? flags.positional[0];
      const date = flagString(flags, "date");
      if (!periodId && !nameArg && !date) {
        throw new CliError("E_CLI_ARGS", "period year-end-close requires --id, --name, --date or a period positional", 2);
      }
      const { book, companyId, auth } = await resolveAuthorizedBook(host, opened, flags, ctx, "period:year-end-close");
      const expectedVersion = parsePositiveInt(
        flagString(flags, "expected-version"),
        "--expected-version",
      );
      const result = await store.yearEndClose({
        companyId,
        bookId: book.id,
        ...(periodId ? { periodId } : {}),
        ...(nameArg ? { name: nameArg } : {}),
        ...(date ? { date } : {}),
        closingAccountId: flagString(flags, "closing-account") ?? flagString(flags, "closing-account-id") ?? null,
        actor: auth ? auth.identity.id : flagString(flags, "actor") ?? null,
        ...authRoleOptions(auth, flags),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      return {
        period: wirePeriod(result.period),
        closingTransaction: result.closingTransaction ? wireTransaction(result.closingTransaction) : null,
      };
    }

    if (name === "gnucash.import" || name === "gnucash.export") {
      const file = flagString(flags, "file");
      if (!file) throw new CliError("E_CLI_ARGS", `${name.replace(".", " ")} requires --file`, 2);
      const formatRaw = (flagString(flags, "format") ?? "auto").toLowerCase();
      if (!["xml", "sqlite", "auto"].includes(formatRaw)) {
        throw new CliError("E_CLI_ARGS", "--format must be xml, sqlite or auto", 2);
      }
      const target = dbTarget(flags, ctx.env);
      if (name === "gnucash.export" && target.path && resolve(file) === resolve(target.path)) {
        throw new CliError(
          "E_CLI_ARGS",
          "gnucash export --file must not overwrite the active --db ledger file",
          2,
        );
      }
      const dryRun = flagBool(flags, "dry-run");
      if (!dryRun && target.path) mkdirSync(dirname(target.path), { recursive: true });
      const gnc = await import("@shing.wong/sure-accounting-host-node/gnucash");
      if (name === "gnucash.import") {
        const { book: resolvedBookBook, companyId, auth } = await resolveAuthorizedBook(host, opened, flags, ctx, "account:manage");
        const bookId = resolvedBookBook.id;
        await authorizeGl(host, opened.driver, flags, ctx, "journal:post", companyId, {
          creatorId: "external-gnucash-import",
        });
        const result = await gnc.importGnuCashFile(store, {
          path: resolve(file),
          format: formatRaw as "xml" | "sqlite" | "auto",
          bookId,
          companyId,
          dryRun,
          ...(auth ? { actorId: auth.identity.id } : {}),
          ...(auth
            ? { actorRoles: auth.roles }
            : flagString(flags, "role")
              ? { actorRole: flagString(flags, "role")! }
              : {}),
        });
        return result as unknown as Record<string, unknown>;
      }
      const exported = await resolveAuthorizedBook(host, opened, flags, ctx, "report:read");
      if (dryRun) {
        const accountCount = await opened.driver.query(
          `SELECT COUNT(*) AS count FROM accounts WHERE company_id = ${opened.driver.engineName === "postgres" ? "$1" : "?"} AND book_id = ${opened.driver.engineName === "postgres" ? "$2" : "?"}`,
          [exported.companyId, exported.book.id],
        );
        return {
          format: formatRaw,
          file: resolve(file),
          planned: true,
          counts: { accounts: Number(accountCount[0]?.count ?? 0) },
        };
      }
      const result = await gnc.exportGnuCashFile(store, {
        path: resolve(file),
        format: formatRaw as "xml" | "sqlite" | "auto",
        bookId: exported.book.id,
        companyId: exported.companyId,
        includeNonPosted: flagBool(flags, "include-non-posted"),
      });
      return result as unknown as Record<string, unknown>;
    }

    throw new CliError("E_CLI_UNSUPPORTED", `unknown GL command '${name}'`, 2);
  } finally {
    if (!options.opened) await opened.driver.close();
  }
}
