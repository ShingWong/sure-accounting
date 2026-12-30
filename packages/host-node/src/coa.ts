// SPDX-License-Identifier: MIT
// Clean-room MIT Chart of Accounts template catalog loader and applier.
// Catalog files live at repository-root catalog/coa/*.json and are validated
// against the canonical Account schema before anything is written.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import { boolParam, newId, readBool } from "./schema.js";
import type { AccountingStore } from "./store.js";

export interface CoaAccountTemplate {
  code: string;
  name: string;
  accountType: string;
  parentCode: string | null;
  normalBalance: "DEBIT" | "CREDIT";
  placeholder: boolean;
  hidden: boolean;
  description: string | null;
}

export interface CoaTemplate {
  $comment?: string;
  $schema?: string;
  id: string;
  name: string;
  description: string;
  version: number;
  currency: string | null;
  accounts: CoaAccountTemplate[];
}

export interface CoaTemplateSummary {
  id: string;
  name: string;
  description: string;
  version: number;
  currency: string | null;
  accountCount: number;
}

export interface CoaApplyResult {
  templateId: string;
  templateName: string;
  bookId: string;
  applied: number;
  skipped: number;
  accounts: Array<{
    id: string;
    code: string;
    name: string;
    accountType: string;
    parentId: string | null;
    placeholder: boolean;
    normalBalance: string;
    reused: boolean;
  }>;
}

const ACCOUNT_TYPES = new Set([
  "ROOT",
  "ASSET",
  "BANK",
  "CASH",
  "RECEIVABLE",
  "LIABILITY",
  "CREDIT",
  "PAYABLE",
  "EQUITY",
  "INCOME",
  "EXPENSE",
  "TRADING",
]);
const CREDIT_NORMAL = new Set(["LIABILITY", "CREDIT", "PAYABLE", "EQUITY", "INCOME"]);
const TEMPLATE_IDS = [
  "us-small-business-gaap",
  "us-saas-tech",
  "us-retail-inventory",
  "us-nonprofit-501c3",
  "us-freelancer-sole-prop",
  "personal-common",
  "holding-multi-entity",
  "us-premium-finance-gaap",
  "us-payment-settlement-gaap",
] as const;

export function coaCatalogDir(): string {
  const fromEnv = process.env.SURE_ACCOUNTING_COA_DIR;
  if (fromEnv && existsSync(fromEnv)) return resolve(fromEnv);
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, "../catalog/coa"),
    resolve(moduleDir, "../../../catalog/coa"),
    resolve(process.cwd(), "catalog/coa"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new AccountingError(
    "E_COA_INVALID",
    "COA catalog directory not found; set SURE_ACCOUNTING_COA_DIR or run from the repository root",
  );
}

function assertRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AccountingError("E_COA_INVALID", `${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

export function validateCoaTemplate(raw: unknown): CoaTemplate {
  const record = assertRecord(raw, "COA template");
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    throw new AccountingError("E_COA_INVALID", "COA template id must match ^[a-z0-9][a-z0-9-]*$");
  }
  const name = typeof record.name === "string" && record.name.trim().length > 0 ? record.name.trim() : null;
  if (!name) throw new AccountingError("E_COA_INVALID", `template "${id}" requires a name`);
  const description =
    typeof record.description === "string" ? record.description : "";
  const version = typeof record.version === "number" && Number.isInteger(record.version) ? record.version : 1;
  const currencyRaw = record.currency;
  const currency = typeof currencyRaw === "string" ? currencyRaw.toUpperCase() : null;
  if (currency !== null && !/^[A-Z]{3}$/.test(currency)) {
    throw new AccountingError("E_COA_INVALID", `template "${id}" currency must be an ISO 4217 code`);
  }
  if (!Array.isArray(record.accounts) || record.accounts.length === 0) {
    throw new AccountingError("E_COA_INVALID", `template "${id}" must contain a non-empty accounts array`);
  }
  const accounts: CoaAccountTemplate[] = [];
  const seen = new Map<string, CoaAccountTemplate>();
  for (let index = 0; index < record.accounts.length; index += 1) {
    const item = assertRecord(record.accounts[index], `accounts[${index}]`);
    const allowed = new Set([
      "code",
      "name",
      "accountType",
      "type",
      "parentCode",
      "parent",
      "normalBalance",
      "placeholder",
      "hidden",
      "description",
    ]);
    for (const key of Object.keys(item)) {
      if (!allowed.has(key)) {
        throw new AccountingError(
          "E_COA_INVALID",
          `template "${id}" accounts[${index}] has unknown field "${key}"`,
        );
      }
    }
    const code = typeof item.code === "string" ? item.code.trim() : "";
    if (!code) throw new AccountingError("E_COA_INVALID", `template "${id}" accounts[${index}] requires a code`);
    if (seen.has(code)) {
      throw new AccountingError("E_COA_INVALID", `template "${id}" has duplicate account code "${code}"`);
    }
    const accountName = typeof item.name === "string" ? item.name.trim() : "";
    if (!accountName) {
      throw new AccountingError("E_COA_INVALID", `template "${id}" account "${code}" requires a name`);
    }
    const typeRaw = item.accountType ?? item.type;
    if (typeof typeRaw !== "string" || !ACCOUNT_TYPES.has(typeRaw)) {
      throw new AccountingError(
        "E_COA_INVALID",
        `template "${id}" account "${code}" has invalid accountType`,
      );
    }
    const normalRaw = item.normalBalance;
    const normalBalance =
      normalRaw === undefined
        ? CREDIT_NORMAL.has(typeRaw)
          ? "CREDIT"
          : "DEBIT"
        : normalRaw;
    if (normalBalance !== "DEBIT" && normalBalance !== "CREDIT") {
      throw new AccountingError(
        "E_COA_INVALID",
        `template "${id}" account "${code}" has invalid normalBalance`,
      );
    }
    const parentRaw = item.parentCode ?? item.parent;
    const parentCode =
      parentRaw === undefined || parentRaw === null || parentRaw === ""
        ? null
        : typeof parentRaw === "string"
          ? parentRaw
          : null;
    if (parentRaw !== undefined && parentRaw !== null && parentRaw !== "" && parentCode === null) {
      throw new AccountingError(
        "E_COA_INVALID",
        `template "${id}" account "${code}" parentCode must be a string`,
      );
    }
    if (parentCode === code) {
      throw new AccountingError("E_COA_INVALID", `template "${id}" account "${code}" cannot parent itself`);
    }
    const placeholder = Boolean(item.placeholder);
    const hidden = Boolean(item.hidden);
    const descriptionValue = typeof item.description === "string" ? item.description : null;
    const account: CoaAccountTemplate = {
      code,
      name: accountName,
      accountType: typeRaw,
      parentCode,
      normalBalance,
      placeholder,
      hidden,
      description: descriptionValue,
    };
    seen.set(code, account);
    accounts.push(account);
  }
  for (const account of accounts) {
    if (account.parentCode !== null && !seen.has(account.parentCode)) {
      throw new AccountingError(
        "E_COA_INVALID",
        `template "${id}" account "${account.code}" references missing parent "${account.parentCode}"`,
      );
    }
  }
  // Reject parent cycles and compute depth for deterministic parent-first insert order.
  const depthOf = new Map<string, number>();
  const visiting = new Set<string>();
  const computeDepth = (code: string): number => {
    const cached = depthOf.get(code);
    if (cached !== undefined) return cached;
    if (visiting.has(code)) {
      throw new AccountingError("E_COA_INVALID", `template "${id}" contains a parent cycle at "${code}"`);
    }
    visiting.add(code);
    const account = seen.get(code)!;
    const depth = account.parentCode === null ? 0 : computeDepth(account.parentCode) + 1;
    visiting.delete(code);
    depthOf.set(code, depth);
    return depth;
  };
  accounts.sort((left, right) => {
    const diff = computeDepth(left.code) - computeDepth(right.code);
    if (diff !== 0) return diff;
    return left.code.localeCompare(right.code);
  });
  return {
    id,
    name,
    description,
    version,
    currency,
    accounts,
    ...(typeof record.$comment === "string" ? { $comment: record.$comment } : {}),
    ...(typeof record.$schema === "string" ? { $schema: record.$schema } : {}),
  };
}

export function loadCoaTemplateFromFile(path: string): CoaTemplate {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new AccountingError(
      "E_COA_INVALID",
      `failed to parse COA template: ${error instanceof Error ? error.message : String(error)}`,
      { path },
      { cause: error },
    );
  }
  return validateCoaTemplate(parsed);
}

export function listCoaTemplates(): CoaTemplateSummary[] {
  const dir = coaCatalogDir();
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  const summaries: CoaTemplateSummary[] = [];
  for (const file of files) {
    const template = loadCoaTemplateFromFile(join(dir, file));
    summaries.push({
      id: template.id,
      name: template.name,
      description: template.description,
      version: template.version,
      currency: template.currency,
      accountCount: template.accounts.length,
    });
  }
  return summaries;
}

export function getCoaTemplate(id: string): CoaTemplate {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    throw new AccountingError("E_COA_TEMPLATE_NOT_FOUND", `unknown COA template "${id}"`);
  }
  const dir = coaCatalogDir();
  const path = join(dir, `${id}.json`);
  if (!existsSync(path)) {
    throw new AccountingError(
      "E_COA_TEMPLATE_NOT_FOUND",
      `unknown COA template "${id}" (available: ${TEMPLATE_IDS.join(", ")})`,
    );
  }
  const template = loadCoaTemplateFromFile(path);
  if (template.id !== id) {
    throw new AccountingError(
      "E_COA_INVALID",
      `COA template file "${id}.json" declares mismatched id "${template.id}"`,
    );
  }
  return template;
}

export async function applyCoaTemplate(
  store: AccountingStore,
  templateId: string,
  options: { bookId?: string; companyId?: string; now?: () => Date } = {},
): Promise<CoaApplyResult> {
  const template = getCoaTemplate(templateId);
  const now = options.now ?? (() => new Date());
  const timestamp = now().toISOString();
  const driver = store.driver;

  let strictFlush = false;
  let resolvedCompanyId = options.companyId ?? "default";
  const hasWorm = await store.hasWormSchema();
  const result = await driver.withTransaction(async (tx) => {
    const ph = (index: number) => placeholderFor(tx as never, index);
    const bookClauses: string[] = [];
    const bookParams: string[] = [];
    if (options.bookId) {
      bookParams.push(options.bookId);
      bookClauses.push(`id = ${ph(bookParams.length)}`);
    }
    if (options.companyId) {
      bookParams.push(options.companyId);
      bookClauses.push(`company_id = ${ph(bookParams.length)}`);
    }
    const bookWhere = bookClauses.length > 0 ? ` WHERE ${bookClauses.join(" AND ")}` : "";
    const bookRows = await tx.query(
      `SELECT id, company_id, root_account_id, root_template_id FROM books${bookWhere} ORDER BY created_at LIMIT 1`,
      bookParams,
    );
    const bookRow = bookRows[0];
    if (!bookRow) {
      throw new AccountingError("E_COMPANY_NOT_FOUND", "no active book found");
    }
    const bookId = String(bookRow.id);
    const companyId = String(bookRow.company_id);
    resolvedCompanyId = companyId;
    if (options.companyId && options.companyId !== companyId) {
      throw new AccountingError(
        "E_COMPANY_NOT_FOUND",
        `book "${bookId}" does not belong to company "${options.companyId}"`,
      );
    }
    const commodityRows =
      template.currency !== null
        ? await tx.query(
            `SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(1)} AND namespace = ${ph(2)} AND mnemonic = ${ph(3)}`,
            [companyId, "CURRENCY", template.currency],
          )
        : [];
    const fallbackRows =
      commodityRows.length > 0
        ? commodityRows
        : await tx.query(
            `SELECT id, mnemonic FROM commodities WHERE company_id = ${ph(1)} AND namespace = ${ph(2)} ORDER BY id LIMIT 1`,
            [companyId, "CURRENCY"],
          );
    const commodity = fallbackRows[0];
    if (!commodity) {
      throw new AccountingError(
        "E_COMPANY_NOT_FOUND",
        `no currency commodity exists for company "${companyId}"`,
      );
    }
    const commodityId = String(commodity.id);
    const fractionRows = await tx.query(
      `SELECT fraction FROM commodities WHERE id = ${ph(1)}`,
      [commodityId],
    );
    const commodityScu = BigInt((fractionRows[0]?.fraction ?? 100) as bigint | number | string);

    const existingRows = await tx.query(
      `SELECT * FROM accounts WHERE book_id = ${ph(1)}`,
      [bookId],
    );
    const codeToAccount = new Map<string, Record<string, unknown>>();
    for (const row of existingRows) {
      if (row.code != null) codeToAccount.set(String(row.code), row);
    }

    const accounts: CoaApplyResult["accounts"] = [];
    let applied = 0;
    let skipped = 0;
    let rootAccountId: string | null =
      bookRow.root_account_id == null ? null : String(bookRow.root_account_id);

    for (const account of template.accounts) {
      const existing = codeToAccount.get(account.code);
      if (existing) {
        const existingParentId = existing.parent_id == null ? null : String(existing.parent_id);
        const expectedParent = account.parentCode ? codeToAccount.get(account.parentCode)?.id : null;
        const expectedParentId = expectedParent == null ? null : String(expectedParent);
        const same =
          String(existing.name) === account.name &&
          String(existing.account_type) === account.accountType &&
          readBool(existing.placeholder) === account.placeholder &&
          String(existing.normal_balance) === account.normalBalance &&
          existingParentId === expectedParentId;
        if (!same) {
          throw new AccountingError(
            "E_CONFLICT",
            `account code "${account.code}" already exists in book with a different definition`,
            { code: account.code, existingId: String(existing.id) },
          );
        }
        skipped += 1;
        accounts.push({
          id: String(existing.id),
          code: account.code,
          name: account.name,
          accountType: account.accountType,
          parentId: existingParentId,
          placeholder: account.placeholder,
          normalBalance: String(existing.normal_balance),
          reused: true,
        });
        if (account.accountType === "ROOT" && rootAccountId === null) {
          rootAccountId = String(existing.id);
        }
        continue;
      }
      const parent = account.parentCode ? codeToAccount.get(account.parentCode) : undefined;
      if (account.parentCode && !parent) {
        throw new AccountingError(
          "E_COA_INVALID",
          `parent account code "${account.parentCode}" was not created for "${account.code}"`,
        );
      }
      const parentId = parent ? String(parent.id) : null;
      const id = newId();
      const values = [
        id,
        companyId,
        bookId,
        account.code,
        account.name,
        account.accountType,
        commodityId,
        commodityScu,
        boolParam(driver, false),
        parentId,
        account.description,
        boolParam(driver, account.hidden),
        boolParam(driver, account.placeholder),
        account.normalBalance,
        boolParam(driver, false),
        1,
        timestamp,
        timestamp,
      ];
      const marks = values.map((_, index) => ph(index + 1)).join(", ");
      await tx.execute(
        `INSERT INTO accounts (id, company_id, book_id, code, name, account_type, commodity_id, commodity_scu, non_std_scu, parent_id, description, hidden, placeholder, normal_balance, archived, version, created_at, updated_at) VALUES (${marks})`,
        values as never[],
      );
      const inserted: Record<string, unknown> = {
        id,
        code: account.code,
        name: account.name,
        account_type: account.accountType,
        parent_id: parentId,
        placeholder: boolParam(driver, account.placeholder),
        normal_balance: account.normalBalance,
      };
      codeToAccount.set(account.code, inserted);
      if (account.accountType === "ROOT" && rootAccountId === null) {
        rootAccountId = id;
      }
      applied += 1;
      accounts.push({
        id,
        code: account.code,
        name: account.name,
        accountType: account.accountType,
        parentId,
        placeholder: account.placeholder,
        normalBalance: account.normalBalance,
        reused: false,
      });
    }

    if (
      rootAccountId !== null ||
      String(bookRow.root_template_id ?? "") !== template.id
    ) {
      await tx.execute(
        `UPDATE books SET root_account_id = ${ph(1)}, root_template_id = ${ph(2)}, updated_at = ${ph(3)}, version = version + 1 WHERE id = ${ph(4)}`,
        [rootAccountId, template.id, timestamp, bookId],
      );
    }
    const resultIds = new Set(accounts.map((account) => account.id));
    const snapshotRows = await tx.query(
      `SELECT * FROM accounts WHERE book_id = ${ph(1)} AND company_id = ${ph(2)}`,
      [bookId, companyId],
    );
    const snapshots = snapshotRows
      .filter((row) => resultIds.has(String(row.id)))
      .map((row) => ({
        id: String(row.id),
        companyId: String(row.company_id),
        bookId: String(row.book_id),
        code: row.code == null ? null : String(row.code),
        name: String(row.name),
        accountType: String(row.account_type),
        commodityId: String(row.commodity_id),
        commodityScu: String(row.commodity_scu),
        nonStdScu: readBool(row.non_std_scu),
        parentId: row.parent_id == null ? null : String(row.parent_id),
        description: row.description == null ? null : String(row.description),
        hidden: readBool(row.hidden),
        placeholder: readBool(row.placeholder),
        normalBalance: String(row.normal_balance),
        archived: readBool(row.archived),
        version: Number(row.version),
      }));
    if (hasWorm) {
      const appended = await store.appendWormEventInTransaction(tx, {
        companyId,
        bookId,
        eventType: "coa.applied",
        objId: template.id,
        payload: {
          templateId: template.id,
          templateName: template.name,
          applied,
          skipped,
          accounts: snapshots,
        },
        occurredAt: timestamp,
        ...(options.now ? { now: options.now } : {}),
      });
      if (appended?.strict) strictFlush = true;
    }
    return {
      templateId: template.id,
      templateName: template.name,
      bookId,
      applied,
      skipped,
      accounts,
    };
  });
  if (strictFlush) await store.flushStrictWorm(resolvedCompanyId, result.bookId);
  return result;
}
