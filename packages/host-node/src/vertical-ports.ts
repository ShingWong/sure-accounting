// SPDX-License-Identifier: MIT
// Capability-scoped, least-privilege vertical host ports for compiled Mode A
// vertical manifests. Frozen capability bindings only; never exposes raw
// StoreDriver or AccountingAuth handles.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  addRational,
  normalizeRational,
  parseRational,
  subRational,
  type RationalAmount,
} from "@shing.wong/sure-accounting-model";
import type { StoreDriver, StoreExecutor } from "@shing.wong/sure-store";
import type { SureVerticalManifest, VerticalCapability } from "@shing.wong/sure-accounting-model/plugin";
import type { AccountingAuth, VerticalAuthorizationInput } from "./auth.js";
import type { AccountingStore } from "./store.js";
import type { ExecutionContext } from "./tx-context.js";
import { assertTransactionScoped } from "./tx-context.js";
import type { CompanyOptionalModules } from "./modules-policy.js";
import { AccountingError } from "./errors.js";
import { readSecretEnv } from "./secret-env.js";
import { placeholderFor } from "./driver.js";
import { readBool } from "./schema.js";
import { appendAuditEventInTransaction } from "./audit-chain.js";
import { postServiceJournalInTransaction } from "./service-journals.js";
import * as subledgers from "./subledgers.js";

export type {
  InvoicePaymentLinkInput,
  InvoicePaymentLinkProvider,
  InvoicePaymentLinkResult,
} from "./payment-link.js";

const CAMEL_KEYS: Readonly<Record<VerticalCapability, string>> = Object.freeze({
  "ledger.post": "ledgerPost",
  "ledger.read": "ledgerRead",
  "trust.assert": "trustAssert",
  "subledger.invoice": "subledgerInvoice",
  "subledger.bill": "subledgerBill",
  "subledger.job": "subledgerJob",
  "subledger.payment": "subledgerPayment",
  "subledger.bank": "subledgerBank",
  "documents.render": "documentsRender",
  "vault.seal": "vaultSeal",
  "audit.append": "auditAppend",
  "demo.contribute": "demoContribute",
  "inventory.port": "inventoryPort",
  "payroll.port": "payrollPort",
  "projects.port": "projectsPort",
});

export interface VerticalWormOptions {
  readonly schema?: boolean;
  readonly appendHook?: (info: any) => Promise<unknown> | unknown;
}

export interface VerticalHostPortsOptions {
  readonly manifest: SureVerticalManifest;
  readonly driver: StoreDriver;
  readonly store: AccountingStore;
  readonly auth?: AccountingAuth | null;
  readonly worm?: VerticalWormOptions | boolean | null;
  readonly effectiveModules?: Partial<CompanyOptionalModules>;
  readonly companyId?: string;
  readonly bookId?: string;
  readonly actorId?: string | null;
  readonly roles?: readonly string[];
  readonly mfaState?: VerticalAuthorizationInput["mfaState"];
  readonly portalOnly?: boolean;
  readonly hostCustomerId?: string | null;
  readonly actorScopes?: Readonly<Record<string, readonly string[]>>;
  /** Optional transaction-bound executor for in-route ledger reads. */
  readonly executor?: StoreExecutor;
}

function deniedCapability(capability: string): never {
  throw new AccountingError("E_CAPABILITY_DENIED", `vertical capability "${capability}" is not available`, {
    capability,
  });
}

export function requireCapability<T = unknown>(ports: unknown, capability: string): T {
  if (!ports || typeof ports !== "object") deniedCapability(capability);
  const record = ports as Record<string, unknown>;
  const camel = (CAMEL_KEYS as Record<string, string>)[capability];
  const value = camel ? record[camel] : undefined;
  const dotted = record[capability];
  const resolved = value !== undefined ? value : dotted;
  if (resolved === undefined) deniedCapability(capability);
  return resolved as T;
}

function parseVaultKey(raw: string, label: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  try {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // fall through
  }
  if (Buffer.byteLength(trimmed, "utf8") === 32) return Buffer.from(trimmed, "utf8");
  throw new AccountingError("E_CLI_ARGS", `${label} must be a 32-byte key (64 hex, base64 or 32 chars)`);
}

function vaultKeys(): Map<string, Buffer> {
  const rawPrimary = readSecretEnv("SURE_ACCOUNTING_VAULT_KEY") ?? readSecretEnv("SURE_ACCOUNTING_MFA_KEY");
  if (!rawPrimary || rawPrimary.trim().length === 0) {
    throw new AccountingError(
      "E_CLI_ARGS",
      "vault.seal requires SURE_ACCOUNTING_VAULT_KEY (or SURE_ACCOUNTING_MFA_KEY) configured",
    );
  }
  const keys = new Map<string, Buffer>();
  const add = (raw: string, label: string): void => {
    const key = parseVaultKey(raw, label);
    keys.set(createHash("sha256").update(key).digest("hex").slice(0, 16), key);
  };
  add(rawPrimary, "SURE_ACCOUNTING_VAULT_KEY");
  const old = readSecretEnv("SURE_ACCOUNTING_VAULT_OLD_KEYS") ?? "";
  for (const [index, part] of old.split(",").map((item) => item.trim()).filter(Boolean).entries()) {
    add(part, `SURE_ACCOUNTING_VAULT_OLD_KEYS[${index}]`);
  }
  return keys;
}

function vaultEncrypt(value: string | Uint8Array): string {
  const keys = vaultKeys();
  const [keyId, key] = [...keys.entries()][0]!;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(keyId, "utf8"));
  const plaintext = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v2:${keyId}:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

function vaultDecrypt(envelope: string, options: { asBytes?: boolean } = {}): string | Uint8Array {
  if (typeof envelope !== "string") throw new AccountingError("E_CLI_ARGS", "vault envelope must be a string");
  const parts = envelope.split(":");
  if (parts.length !== 5 || parts[0] !== "v2") {
    throw new AccountingError("E_CLI_ARGS", "vault envelope must use v2:<keyId>:<iv>:<tag>:<ciphertext>");
  }
  const [, keyId, ivText, tagText, cipherText] = parts as [string, string, string, string, string];
  const keys = vaultKeys();
  const key = keys.get(keyId);
  if (!key) throw new AccountingError("E_CLI_ARGS", "vault key id is not configured");
  try {
    const iv = Buffer.from(ivText, "base64");
    const tag = Buffer.from(tagText, "base64");
    const ciphertext = Buffer.from(cipherText, "base64");
    if (iv.length !== 12 || tag.length !== 16) throw new Error("invalid v2 envelope lengths");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(keyId, "utf8"));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return options.asBytes ? new Uint8Array(plaintext) : plaintext.toString("utf8");
  } catch (error) {
    throw new AccountingError("E_CLI_ARGS", "vault envelope authentication failed", undefined, { cause: error });
  }
}

function ensureBoundScope(
  boundCompanyId: string | undefined,
  boundBookId: string | undefined,
  requested?: { readonly companyId?: string; readonly bookId?: string },
): { readonly companyId: string; readonly bookId: string } {
  const requestedCompany = requested?.companyId?.trim();
  const requestedBook = requested?.bookId?.trim();
  if (boundCompanyId && requestedCompany && requestedCompany !== boundCompanyId) {
    throw new AccountingError("E_AUTH_DENIED", "cross-company vertical port access denied");
  }
  if (boundBookId && requestedBook && requestedBook !== boundBookId) {
    throw new AccountingError("E_AUTH_DENIED", "cross-book vertical port access denied");
  }
  const companyId = boundCompanyId ?? requestedCompany;
  const bookId = boundBookId ?? requestedBook;
  if (!companyId || !bookId) {
    throw new AccountingError("E_CLI_ARGS", "companyId and bookId scope are required");
  }
  return { companyId, bookId };
}

function asRational(value: RationalAmount): { num: string; denom: string } {
  const normalized = normalizeRational(value);
  return { num: normalized.num.toString(), denom: normalized.denom.toString() };
}

export function createVerticalHostPorts(options: VerticalHostPortsOptions): Readonly<Record<string, unknown>> {
  const { manifest, store, auth } = options;
  const driver = options.driver;
  const effective = options.effectiveModules ?? {};
  const boundCompanyId = options.companyId;
  const boundBookId = options.bookId;
  const wormSchema =
    typeof options.worm === "boolean"
      ? options.worm
      : Boolean(options.worm && typeof options.worm === "object" && options.worm.schema === true);
  const wormAppendHook =
    options.worm && typeof options.worm === "object" && typeof options.worm.appendHook === "function"
      ? options.worm.appendHook
      : undefined;
  const declared = new Set<VerticalCapability>([
    ...manifest.compatibility.requiredCapabilities,
    ...(manifest.compatibility.optionalCapabilities ?? []),
  ]);
  const bindings: Record<string, unknown> = {};

  if (declared.has("ledger.post")) {
    bindings.ledgerPost = Object.freeze({
      async postJournalInTransaction(ctx: ExecutionContext, input: Record<string, unknown>) {
        assertTransactionScoped(ctx.tx);
        if (boundCompanyId && ctx.companyId !== boundCompanyId) {
          throw new AccountingError("E_AUTH_DENIED", "cross-company vertical posting denied");
        }
        if (boundBookId && ctx.bookId !== boundBookId) {
          throw new AccountingError("E_AUTH_DENIED", "cross-book vertical posting denied");
        }
        return postServiceJournalInTransaction(
          ctx,
          {
            ...input,
            ...(input.verticalId === undefined ? { verticalId: manifest.id } : {}),
            ...(input.companyId === undefined ? { companyId: ctx.companyId } : {}),
            ...(input.bookId === undefined ? { bookId: ctx.bookId } : {}),
          },
          {
            store,
            expectedVerticalId: manifest.id,
            expectedCompanyId: ctx.companyId,
            expectedBookId: ctx.bookId,
            wormSchema,
            ...(wormAppendHook ? { wormAppendHook } : {}),
            servicePrincipalId: null,
            actorRoles: ["system_admin"],
          },
        );
      },
    });
  }

  if (declared.has("ledger.read")) {
    const directExecutor = options.executor;
    const accountFromRow = (row: Record<string, unknown>) => ({
      id: String(row.id),
      companyId: String(row.company_id),
      bookId: String(row.book_id),
      code: row.code == null ? null : String(row.code),
      name: String(row.name),
      accountType: String(row.account_type),
      commodityId: String(row.commodity_id),
      commodityScu: BigInt(row.commodity_scu as bigint | number | string),
      nonStdScu: readBool(row.non_std_scu),
      parentId: row.parent_id == null ? null : String(row.parent_id),
      description: row.description == null ? null : String(row.description),
      hidden: readBool(row.hidden),
      placeholder: readBool(row.placeholder),
      normalBalance: String(row.normal_balance),
      archived: readBool(row.archived),
      version: Number(row.version),
    });
    bindings.ledgerRead = Object.freeze({
      async listAccounts(
        scope: {
          companyId?: string;
          bookId?: string;
          includeArchived?: boolean;
          accountType?: string;
          code?: string;
        } = {},
      ) {
        const { companyId, bookId } = ensureBoundScope(boundCompanyId, boundBookId, scope);
        if (!directExecutor) {
          return store.listAccounts(bookId, {
            companyId,
            ...(scope.includeArchived !== undefined ? { includeArchived: scope.includeArchived } : {}),
            ...(scope.accountType ? { accountType: scope.accountType } : {}),
            ...(scope.code ? { code: scope.code } : {}),
          });
        }
        const p = (index: number) => placeholderFor(directExecutor as never, index);
        const params: string[] = [companyId, bookId];
        const clauses = [`company_id = ${p(1)}`, `book_id = ${p(2)}`];
        if (scope.accountType) {
          params.push(scope.accountType);
          clauses.push(`account_type = ${p(params.length)}`);
        }
        if (scope.code) {
          params.push(scope.code);
          clauses.push(`code = ${p(params.length)}`);
        }
        if (!scope.includeArchived) {
          clauses.push(driver.engineName === "postgres" ? "archived = FALSE" : "archived = 0");
        }
        const rows = await directExecutor.query(
          `SELECT * FROM accounts WHERE ${clauses.join(" AND ")} ORDER BY COALESCE(code, ''), name, id`,
          params as never[],
        );
        return rows.map(accountFromRow);
      },
      async getAccountByCode(
        code: string,
        scope: { companyId?: string; bookId?: string } = {},
      ) {
        if (typeof code !== "string" || code.trim() === "") {
          throw new AccountingError("E_CLI_ARGS", "account code is required");
        }
        const { companyId, bookId } = ensureBoundScope(boundCompanyId, boundBookId, scope);
        if (!directExecutor) return store.getAccountByCode(bookId, code.trim(), companyId);
        const p = (index: number) => placeholderFor(directExecutor as never, index);
        const rows = await directExecutor.query(
          `SELECT * FROM accounts WHERE book_id = ${p(1)} AND code = ${p(2)} AND company_id = ${p(3)} LIMIT 1`,
          [bookId, code.trim(), companyId] as never[],
        );
        return rows[0] ? accountFromRow(rows[0]) : null;
      },
      async getTrialBalance(
        scope: {
          companyId?: string;
          bookId?: string;
          statuses?: readonly string[];
          asOf?: string | null;
          currencyId?: string;
        } = {},
      ) {
        const { companyId, bookId } = ensureBoundScope(boundCompanyId, boundBookId, scope);
        if (!directExecutor) {
          return store.trialBalanceReport({
            companyId,
            bookId,
            statuses: [...(scope.statuses ?? ["posted"])],
            asOf: scope.asOf ?? null,
            ...(scope.currencyId ? { currencyId: scope.currencyId } : {}),
          });
        }
        const p = (index: number) => placeholderFor(directExecutor as never, index);
        const statuses = [...(scope.statuses ?? ["posted"])];
        if (statuses.length === 0) return { bookId, asOf: scope.asOf ?? null, statuses, accounts: [], total: { num: "0", denom: "1" }, totalDebit: { num: "0", denom: "1" }, totalCredit: { num: "0", denom: "1" }, difference: { num: "0", denom: "1" }, balanced: true };
        const splitParams: unknown[] = [companyId, bookId];
        const statusMarks = statuses.map((status, index) => {
          splitParams.push(status);
          return p(index + 3);
        });
        let splitSql = `SELECT s.account_id, s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id WHERE t.company_id = ${p(1)} AND s.company_id = t.company_id AND t.book_id = ${p(2)} AND t.status IN (${statusMarks.join(", ")})`;
        if (scope.asOf) {
          splitParams.push(scope.asOf);
          splitSql += ` AND t.post_date <= ${p(splitParams.length)}`;
        }
        if (scope.currencyId) {
          splitParams.push(scope.currencyId);
          splitSql += ` AND t.currency_id = ${p(splitParams.length)}`;
        }
        const splitRows = await directExecutor.query(splitSql, splitParams as never[]);
        const totals = new Map<string, RationalAmount>();
        for (const row of splitRows) {
          const accountId = String(row.account_id);
          const current = totals.get(accountId) ?? { num: 0n, denom: 1n };
          totals.set(accountId, addRational(current, normalizeRational({
            num: BigInt(row.value_num as bigint | number | string),
            denom: BigInt(row.value_denom as bigint | number | string),
          })));
        }
        const accountRows = await directExecutor.query(
          `SELECT * FROM accounts WHERE company_id = ${p(1)} AND book_id = ${p(2)} ORDER BY COALESCE(code, ''), name, id`,
          [companyId, bookId] as never[],
        );
        const accounts = [];
        let totalDebit: RationalAmount = { num: 0n, denom: 1n };
        let totalCredit: RationalAmount = { num: 0n, denom: 1n };
        for (const row of accountRows) {
          const account = accountFromRow(row);
          const value = totals.get(account.id) ?? { num: 0n, denom: 1n };
          const debit = value.num > 0n ? value : { num: 0n, denom: 1n };
          const credit = value.num < 0n ? { num: -value.num, denom: value.denom } : { num: 0n, denom: 1n };
          totalDebit = addRational(totalDebit, debit);
          totalCredit = addRational(totalCredit, credit);
          accounts.push({
            accountId: account.id,
            code: account.code,
            name: account.name,
            accountType: account.accountType,
            normalBalance: account.normalBalance,
            currencyId: account.commodityId,
            value,
            debit,
            credit,
          });
        }
        const difference = subRational(totalDebit, totalCredit);
        return {
          bookId,
          asOf: scope.asOf ?? null,
          statuses,
          accounts,
          total: difference,
          totalDebit,
          totalCredit,
          difference,
          balanced: difference.num === 0n,
        };
      },
    });
  }

  if (declared.has("trust.assert")) {
    bindings.trustAssert = Object.freeze({
      async assertTrustAccountSegregation(
        ctx: ExecutionContext,
        input: { accountCode: string; minimumBalance?: unknown },
      ) {
        assertTransactionScoped(ctx.tx);
        if (boundCompanyId && ctx.companyId !== boundCompanyId) {
          throw new AccountingError("E_AUTH_DENIED", "cross-company trust assertion denied");
        }
        if (boundBookId && ctx.bookId !== boundBookId) {
          throw new AccountingError("E_AUTH_DENIED", "cross-book trust assertion denied");
        }
        const code = String(input?.accountCode ?? "").trim();
        if (!code) throw new AccountingError("E_CLI_ARGS", "accountCode is required");
        const p = (index: number) => placeholderFor(ctx.tx as never, index);
        const rows = await ctx.tx.query(
          `SELECT id, code, name, description, account_type, normal_balance, archived, placeholder FROM accounts WHERE book_id = ${p(1)} AND company_id = ${p(2)} AND code = ${p(3)} LIMIT 1`,
          [ctx.bookId, ctx.companyId, code],
        );
        const account = rows[0];
        if (!account) throw new AccountingError("E_ACCOUNT_NOT_FOUND", `account "${code}" does not exist in the active book`);
        const classification = `${String(account.code ?? "")} ${String(account.name ?? "")} ${String(account.description ?? "")}`.toLowerCase();
        const accountType = String(account.account_type);
        if (
          !["ASSET", "LIABILITY"].includes(accountType) ||
          !/(trust|escrow)/.test(classification)
        ) {
          throw new AccountingError(
            "E_CLI_ARGS",
            `account "${code}" is not classified as a trust or escrow asset/liability account`,
          );
        }
        const splitRows = await ctx.tx.query(
          `SELECT s.value_num, s.value_denom FROM splits s JOIN transactions t ON t.id = s.tx_id WHERE s.account_id = ${p(1)} AND s.company_id = ${p(2)} AND t.status = 'posted'`,
          [String(account.id), ctx.companyId],
        );
        let balance: RationalAmount = { num: 0n, denom: 1n };
        for (const row of splitRows) {
          balance = addRational(balance, normalizeRational({
            num: BigInt(row.value_num as bigint | number | string),
            denom: BigInt(row.value_denom as bigint | number | string),
          }));
        }
        if (String(account.normal_balance) === "CREDIT") {
          balance = normalizeRational({ num: -balance.num, denom: balance.denom });
        }
        let minimum: RationalAmount = { num: 0n, denom: 1n };
        if (input.minimumBalance !== undefined && input.minimumBalance !== null) {
          try {
            minimum = normalizeRational(parseRational(input.minimumBalance, "minimumBalance"));
          } catch (error) {
            throw new AccountingError(
              "E_CLI_ARGS",
              error instanceof Error ? error.message.replace(/^E_CLI_ARGS:\s*/, "") : "invalid minimumBalance",
            );
          }
        }
        if (balance.num * minimum.denom < minimum.num * balance.denom) {
          throw new AccountingError(
            "E_CLI_ARGS",
            `trust account "${code}" balance is below the required minimum`,
            { accountCode: code, balance: asRational(balance), minimumBalance: asRational(minimum) },
          );
        }
        return {
          accountCode: code,
          accountId: String(account.id),
          accountType,
          balance: asRational(balance),
          minimumBalance: asRational(minimum),
        };
      },
    });
  }

  if (declared.has("subledger.invoice")) {
    bindings.subledgerInvoice = Object.freeze({
      async createInvoiceInTransaction(
        ctx: ExecutionContext,
        input: Record<string, unknown>,
      ) {
        assertTransactionScoped(ctx.tx);
        if (boundCompanyId && ctx.companyId !== boundCompanyId) {
          throw new AccountingError("E_AUTH_DENIED", "cross-company subledger invoice denied");
        }
        return subledgers.createInvoiceInTransaction(
          ctx.tx,
          store,
          {
            ...(input as any),
            companyId: ctx.companyId,
            bookId: ctx.bookId,
            docType: (input as any).docType ?? "invoice",
          },
          { wormSchema },
        );
      },
    });
  }
  if (declared.has("subledger.bill")) {
    bindings.subledgerBill = Object.freeze({
      async createBillInTransaction(
        ctx: ExecutionContext,
        input: Record<string, unknown>,
      ) {
        assertTransactionScoped(ctx.tx);
        if (boundCompanyId && ctx.companyId !== boundCompanyId) {
          throw new AccountingError("E_AUTH_DENIED", "cross-company subledger bill denied");
        }
        return subledgers.createInvoiceInTransaction(
          ctx.tx,
          store,
          {
            ...(input as any),
            companyId: ctx.companyId,
            bookId: ctx.bookId,
            docType: (input as any).docType ?? "bill",
          },
          { wormSchema },
        );
      },
    });
  }
  if (declared.has("subledger.job")) {
    bindings.subledgerJob = Object.freeze({
      async createJobInTransaction(ctx: ExecutionContext, input: Record<string, unknown>) {
        assertTransactionScoped(ctx.tx);
        if (boundCompanyId && ctx.companyId !== boundCompanyId) {
          throw new AccountingError("E_AUTH_DENIED", "cross-company subledger job denied");
        }
        return subledgers.createJobInTransaction(ctx.tx, {
          ...(input as any),
          companyId: ctx.companyId,
          bookId: ctx.bookId,
        });
      },
    });
  }
  if (declared.has("subledger.payment")) {
    const scopedContext = (ctx: ExecutionContext): ExecutionContext => {
      assertTransactionScoped(ctx.tx);
      if (boundCompanyId && ctx.companyId !== boundCompanyId) {
        throw new AccountingError("E_AUTH_DENIED", "cross-company subledger payment denied");
      }
      if (boundBookId && ctx.bookId !== boundBookId) {
        throw new AccountingError("E_AUTH_DENIED", "cross-book subledger payment denied");
      }
      const portalOnly = options.portalOnly === true || ctx.portalOnly === true;
      const hostCustomerId =
        ctx.hostCustomerId !== undefined && ctx.hostCustomerId !== null
          ? ctx.hostCustomerId
          : options.hostCustomerId ?? null;
      const mergedScopes: Record<string, readonly string[]> = {
        ...(options.actorScopes ?? {}),
        ...(ctx.actorScopes ?? {}),
      };
      const actorScopes = Object.keys(mergedScopes).length > 0
        ? Object.freeze(
            Object.fromEntries(
              Object.entries(mergedScopes).map(([key, values]) => [
                key,
                Object.freeze([...values].map((value) => String(value))),
              ]),
            ),
          )
        : undefined;
      return Object.freeze({
        ...ctx,
        ...(portalOnly ? { portalOnly: true } : {}),
        ...(hostCustomerId !== null ? { hostCustomerId } : {}),
        ...(actorScopes !== undefined ? { actorScopes } : {}),
      });
    };
    const denyPortalMutation = (scoped: ExecutionContext): void => {
      if (scoped.portalOnly === true) {
        throw new AccountingError("E_AUTH_DENIED", "portal context cannot invoke mutating subledger.payment operations");
      }
    };
    const resolvePortalReadCustomer = (scoped: ExecutionContext, requested: unknown): string | undefined => {
      if (scoped.portalOnly !== true) return requested === undefined ? undefined : String(requested);
      const scopeValues = scoped.actorScopes?.host_customer_id;
      let allowed: string[];
      if (Array.isArray(scopeValues) && scopeValues.length > 0) {
        allowed = [...new Set(scopeValues.map((value) => String(value).trim()).filter(Boolean))];
      } else if (typeof scoped.hostCustomerId === "string" && scoped.hostCustomerId.trim() !== "") {
        allowed = [scoped.hostCustomerId.trim()];
      } else {
        allowed = [];
      }
      if (allowed.length !== 1) {
        throw new AccountingError("E_AUTH_DENIED", "portal scope requires exactly one host_customer_id");
      }
      const requestedText = requested === undefined || requested === null ? "" : String(requested).trim();
      if (requestedText !== "" && requestedText !== allowed[0]) {
        throw new AccountingError("E_AUTH_DENIED", "cross-customer portal access denied");
      }
      return allowed[0];
    };
    bindings.subledgerPayment = Object.freeze({
      async allocatePayment(ctx: ExecutionContext, input: Record<string, unknown>) {
        const scoped = scopedContext(ctx);
        denyPortalMutation(scoped);
        return subledgers.allocatePaymentInTransaction(scoped.tx, store, scoped, input as Record<string, any>);
      },
      async reversePaymentAllocation(ctx: ExecutionContext, input: Record<string, unknown>) {
        const scoped = scopedContext(ctx);
        denyPortalMutation(scoped);
        return subledgers.reversePaymentAllocationInTransaction(scoped.tx, store, scoped, input as Record<string, any>);
      },
      async createCreditNoteInTransaction(ctx: ExecutionContext, input: Record<string, unknown>) {
        const scoped = scopedContext(ctx);
        denyPortalMutation(scoped);
        return subledgers.createCreditNoteInTransactionCapability(scoped.tx, store, scoped, input as Record<string, any>);
      },
      async createRecoveryInvoiceInTransaction(ctx: ExecutionContext, input: Record<string, unknown>) {
        const scoped = scopedContext(ctx);
        denyPortalMutation(scoped);
        return subledgers.createRecoveryInvoiceInTransaction(scoped.tx, store, scoped, input as Record<string, any>);
      },
      async getCustomerOpenBalance(ctx: ExecutionContext, input: Record<string, unknown> = {}) {
        const scoped = scopedContext(ctx);
        const customerId = resolvePortalReadCustomer(scoped, input.customerId);
        const readContext =
          customerId !== undefined ? Object.freeze({ ...scoped, hostCustomerId: customerId }) : scoped;
        return subledgers.getCustomerOpenBalanceInTransaction(
          readContext.tx,
          readContext,
          { ...input, ...(customerId !== undefined ? { customerId } : {}) } as { customerId?: string },
        );
      },
      async listOpenInvoicesForCustomer(ctx: ExecutionContext, input: Record<string, unknown> = {}) {
        const scoped = scopedContext(ctx);
        const customerId = resolvePortalReadCustomer(scoped, input.customerId);
        const readContext =
          customerId !== undefined ? Object.freeze({ ...scoped, hostCustomerId: customerId }) : scoped;
        return subledgers.listOpenInvoicesForCustomerInTransaction(
          readContext.tx,
          readContext,
          { ...input, ...(customerId !== undefined ? { customerId } : {}) } as { customerId?: string },
        );
      },
    });
  }
  if (declared.has("subledger.bank")) {
    const scopedContext = (ctx: ExecutionContext): ExecutionContext => {
      assertTransactionScoped(ctx.tx);
      if (boundCompanyId && ctx.companyId !== boundCompanyId) {
        throw new AccountingError("E_AUTH_DENIED", "cross-company subledger bank denied");
      }
      if (boundBookId && ctx.bookId !== boundBookId) {
        throw new AccountingError("E_AUTH_DENIED", "cross-book subledger bank denied");
      }
      return ctx;
    };
    bindings.subledgerBank = Object.freeze({
      async listUnmatchedBankLines(ctx: ExecutionContext, filter: Record<string, unknown> = {}) {
        const scoped = scopedContext(ctx);
        return subledgers.listUnmatchedBankLinesInTransaction(scoped.tx, scoped, filter as Record<string, any>);
      },
      async getBankLine(ctx: ExecutionContext, input: Record<string, unknown>) {
        const scoped = scopedContext(ctx);
        return subledgers.getBankLineInTransaction(scoped.tx, scoped, input as { bankLineId?: string; lineId?: string });
      },
      async matchBankLineToJournal(ctx: ExecutionContext, input: Record<string, unknown>) {
        const scoped = scopedContext(ctx);
        return subledgers.matchBankLineToJournalInTransaction(scoped.tx, store, scoped, input as Record<string, any>);
      },
    });
  }

  if (declared.has("documents.render")) {
    bindings.documentsRender = Object.freeze({
      async renderDocument(input: unknown) {
        const mod = await import("@shing.wong/sure-document");
        return mod.renderDocument(input as never);
      },
      async render(input: unknown) {
        const mod = await import("@shing.wong/sure-document");
        return mod.renderDocument(input as never);
      },
    });
  }

  if (declared.has("vault.seal")) {
    bindings.vaultSeal = Object.freeze({
      encrypt: vaultEncrypt,
      decrypt: vaultDecrypt,
      seal: vaultEncrypt,
      unseal: (envelope: string) => vaultDecrypt(envelope),
    });
  }

  if (declared.has("audit.append")) {
    bindings.auditAppend = Object.freeze({
      async append(
        ctx: ExecutionContext,
        input: {
          eventType: string;
          objType?: string | null;
          objId?: string | null;
          summary?: Record<string, unknown>;
          worm?: boolean;
          wormEventType?: string;
        },
      ) {
        assertTransactionScoped(ctx.tx);
        if (boundCompanyId && ctx.companyId !== boundCompanyId) {
          throw new AccountingError("E_AUTH_DENIED", "cross-company audit append denied");
        }
        if (typeof input?.eventType !== "string" || input.eventType.trim() === "") {
          throw new AccountingError("E_CLI_ARGS", "eventType is required");
        }
        const event = await appendAuditEventInTransaction(ctx.tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.actorId ?? options.actorId ?? null,
          actorRole: "vertical_port",
          eventType: input.eventType.trim(),
          objType: input.objType ?? null,
          objId: input.objId ?? null,
          summary: input.summary ?? {},
          occurredAt: new Date(ctx.now).toISOString(),
        });
        let wormEntryHash: string | null = null;
        if ((input.worm === true || wormAppendHook) && (wormSchema || wormAppendHook)) {
          const appended = await store.appendWormEventInTransaction(ctx.tx, {
            companyId: ctx.companyId,
            bookId: ctx.bookId,
            eventType: input.wormEventType ?? "policy.changed",
            objId: input.objId ?? event.id,
            payload: { eventType: input.eventType, summary: input.summary ?? {}, auditHash: event.auditHash },
            occurredAt: new Date(ctx.now).toISOString(),
          });
          if (appended) wormEntryHash = appended.entryHash;
        }
        return { ...event, wormEntryHash };
      },
      async appendAuditEvent(ctx: ExecutionContext, input: any) {
        return (bindings.auditAppend as any).append(ctx, input);
      },
    });
  }

  if (declared.has("demo.contribute")) {
    const reservedCompanyIds = Object.freeze([
      ...(manifest.demoContributor?.reservedCompanyIds ?? []),
    ]);
    bindings.demoContribute = Object.freeze({
      id: manifest.demoContributor?.id ?? null,
      reservedCompanyIds,
      isReservedCompany: (companyId: string) => reservedCompanyIds.includes(companyId),
      async seed(_ctx: ExecutionContext, input: { companyId?: string } = {}) {
        return {
          contributor: manifest.demoContributor?.id ?? null,
          companyId: input.companyId ?? boundCompanyId ?? null,
          reservedCompanyIds: [...reservedCompanyIds],
        };
      },
    });
  }

  const optionalModulePort = (capability: VerticalCapability, moduleKey: "inventory" | "payroll" | "projects"): void => {
    if (!declared.has(capability)) return;
    const enabled = effective[moduleKey] === true;
    const key = CAMEL_KEYS[capability];
    const value = enabled
      ? Object.freeze({ module: moduleKey, available: true })
      : null;
    bindings[key] = value;
  };
  optionalModulePort("inventory.port", "inventory");
  optionalModulePort("payroll.port", "payroll");
  optionalModulePort("projects.port", "projects");

  const authorize = async (
    reqCtx: {
      readonly userId?: string | null;
      readonly actorId?: string | null;
      readonly session?: { readonly userId?: string | null; readonly id?: string | null } | null;
      readonly companyId?: string;
      readonly roles?: readonly string[];
      readonly mfaState?: VerticalAuthorizationInput["mfaState"];
      readonly resourceScope?: Readonly<Record<string, unknown>> | null;
    } | null | undefined,
    input: { readonly action: string; readonly resourceScope?: Readonly<Record<string, unknown>> | null },
  ): Promise<void> => {
    if (!auth) return;
    const userId =
      reqCtx?.userId ??
      reqCtx?.actorId ??
      reqCtx?.session?.userId ??
      reqCtx?.session?.id ??
      options.actorId ??
      null;
    if (!userId) throw new AccountingError("E_AUTH_DENIED", "vertical route authorization requires a user");
    const companyId = boundCompanyId ?? reqCtx?.companyId;
    if (!companyId) throw new AccountingError("E_AUTH_DENIED", "vertical route authorization requires a company");
    if (boundCompanyId && reqCtx?.companyId && reqCtx.companyId !== boundCompanyId) {
      throw new AccountingError("E_AUTH_DENIED", "cross-company vertical route authorization denied");
    }
    await auth.authorizeVertical({
      principal: { id: userId, roles: reqCtx?.roles ?? options.roles ?? [] },
      userId,
      companyId,
      verticalId: manifest.id,
      verticalEnabled: true,
      action: input.action,
      resourceScope: input.resourceScope ?? reqCtx?.resourceScope ?? {},
      mfaState: reqCtx?.mfaState ?? options.mfaState ?? {
        verified: false,
        verifiedAt: null,
      },
      ...((reqCtx as any)?.tx ? { executor: (reqCtx as any).tx } : {}),
    });
  };

  const result: Record<string, unknown> = { authorize };
  for (const capability of declared) {
    const camel = CAMEL_KEYS[capability];
    const binding = bindings[camel];
    if (binding === undefined) continue;
    result[camel] = binding;
    result[capability] = binding;
  }
  return Object.freeze(result);
}
