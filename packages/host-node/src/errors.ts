// SPDX-License-Identifier: MIT
// Stable public error type. Every thrown error carries a stable E_* code,
// HTTP status and CLI exit code from docs/ERRORS.md.

export type AccountingErrorCode =
  | "E_CLI_AGENT"
  | "E_CLI_ARGS"
  | "E_CLI_UNSUPPORTED"
  | "E_WASM_ABI_MISMATCH"
  | "E_NUMERIC_OVERFLOW"
  | "E_UNBALANCED_TX"
  | "E_PLACEHOLDER_ACCOUNT"
  | "E_ACCOUNT_ARCHIVED"
  | "E_TX_IMMUTABLE"
  | "E_PERIOD_CLOSED"
  | "E_TX_NOT_FOUND"
  | "E_DB_NOT_FOUND"
  | "E_PERIOD_NOT_FOUND"
  | "E_COA_TEMPLATE_NOT_FOUND"
  | "E_COA_INVALID"
  | "E_ACCOUNT_NOT_FOUND"
  | "E_COMPANY_NOT_FOUND"
  | "E_CONFLICT"
  | "E_LOCK_HELD"
  | "E_LOCK_EXPIRED"
  | "E_AUTH_UNAUTHENTICATED"
  | "E_AUTH_DENIED"
  | "E_AUTH_UNAVAILABLE"
  | "E_MFA_REQUIRED"
  | "E_MFA_INVALID"
  | "E_MFA_CONFIG"
  | "E_RATE_LIMITED"
  | "E_STORE_UNSUPPORTED"
  | "E_WORM_WRITE_FAILED"
  | "E_WORM_VERIFY_FAILED"
  | "E_WORM_PENDING_BLOCKED"
  | "E_WORM_BACKUP_FAILED"
  | "E_REPORT_GUARD"
  | "E_MAIL_DISABLED"
  | "E_AI_DISABLED"
  | "E_AI_POLICY_DENIED"
  | "E_IMPORT_INVALID"
  | "E_SUBLEDGER_NOT_FOUND"
  | "E_SUBLEDGER_IMMUTABLE"
  | "E_INVOICE_OVERPAID"
  | "E_PERIOD_CLOSE_BLOCKED"
  | "E_FX_RATE_MISSING"
  | "E_BANK_IMPORT_INVALID"
  | "E_RECONCILIATION_MISMATCH"
  | "E_BRANDING_INVALID"
  | "E_SVG"
  | "E_MODULE_DISABLED"
  | "E_MODULE_DEPENDENCY_BLOCKED"
  | "E_SERVICE_AUTH_FAILED"
  | "E_OUTBOX_DEAD_LETTER"
  | "E_CAPABILITY_DENIED"
  | "E_NOT_FOUND"
  | "E_INVENTORY_NOT_FOUND"
  | "E_INVENTORY_INSUFFICIENT_STOCK"
  | "E_INVENTORY_SERIAL_CONFLICT"
  | "E_INVENTORY_IMMUTABLE"
  | "E_PAYROLL_NOT_FOUND"
  | "E_PAYROLL_INVALID_STATE"
  | "E_PAYROLL_SOD_VIOLATION"
  | "E_PAYROLL_NEGATIVE_NET"
  | "E_PAYROLL_INVALID_BANK"
  | "E_PAYROLL_UNSUPPORTED_SCENARIO"
  | "E_SCHEMA_MIGRATION_CONFLICT"
  | "E_SCHEMA_INCOMPATIBLE"
  | "E_VERTICAL_UNTRUSTED_PATH"
  | "E_VERTICAL_MANIFEST"
  | "E_PII_KEY_CONFIG"
  | "E_PROJECT_NOT_FOUND"
  | "E_PROJECT_INVALID_STATE"
  | "E_PROJECT_ALREADY_BILLED"
  | "E_COMMISSION_ALREADY_PAID"
  | "E_CLI_FAILED";

interface ErrorMeta {
  httpStatus: number;
  exitCode: number;
}

const ERROR_META: Record<AccountingErrorCode, ErrorMeta> = {
  E_CLI_AGENT: { httpStatus: 0, exitCode: 2 },
  E_CLI_ARGS: { httpStatus: 0, exitCode: 2 },
  E_CLI_UNSUPPORTED: { httpStatus: 0, exitCode: 2 },
  E_WASM_ABI_MISMATCH: { httpStatus: 500, exitCode: 1 },
  E_NUMERIC_OVERFLOW: { httpStatus: 400, exitCode: 1 },
  E_UNBALANCED_TX: { httpStatus: 422, exitCode: 1 },
  E_PLACEHOLDER_ACCOUNT: { httpStatus: 422, exitCode: 1 },
  E_ACCOUNT_ARCHIVED: { httpStatus: 422, exitCode: 1 },
  E_TX_IMMUTABLE: { httpStatus: 409, exitCode: 1 },
  E_PERIOD_CLOSED: { httpStatus: 409, exitCode: 1 },
  E_TX_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_DB_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_PERIOD_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_COA_TEMPLATE_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_COA_INVALID: { httpStatus: 422, exitCode: 1 },
  E_ACCOUNT_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_COMPANY_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_CONFLICT: { httpStatus: 409, exitCode: 4 },
  E_LOCK_HELD: { httpStatus: 409, exitCode: 4 },
  E_LOCK_EXPIRED: { httpStatus: 409, exitCode: 4 },
  E_AUTH_UNAUTHENTICATED: { httpStatus: 401, exitCode: 3 },
  E_AUTH_DENIED: { httpStatus: 403, exitCode: 3 },
  E_AUTH_UNAVAILABLE: { httpStatus: 503, exitCode: 3 },
  E_MFA_REQUIRED: { httpStatus: 401, exitCode: 3 },
  E_MFA_INVALID: { httpStatus: 401, exitCode: 3 },
  E_MFA_CONFIG: { httpStatus: 500, exitCode: 1 },
  E_RATE_LIMITED: { httpStatus: 429, exitCode: 1 },
  E_STORE_UNSUPPORTED: { httpStatus: 500, exitCode: 1 },
  E_WORM_WRITE_FAILED: { httpStatus: 502, exitCode: 1 },
  E_WORM_VERIFY_FAILED: { httpStatus: 500, exitCode: 1 },
  E_WORM_PENDING_BLOCKED: { httpStatus: 409, exitCode: 1 },
  E_WORM_BACKUP_FAILED: { httpStatus: 502, exitCode: 1 },
  E_REPORT_GUARD: { httpStatus: 500, exitCode: 1 },
  E_MAIL_DISABLED: { httpStatus: 503, exitCode: 1 },
  E_AI_DISABLED: { httpStatus: 503, exitCode: 1 },
  E_AI_POLICY_DENIED: { httpStatus: 403, exitCode: 3 },
  E_IMPORT_INVALID: { httpStatus: 422, exitCode: 1 },
  E_SUBLEDGER_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_SUBLEDGER_IMMUTABLE: { httpStatus: 409, exitCode: 1 },
  E_INVOICE_OVERPAID: { httpStatus: 409, exitCode: 1 },
  E_PERIOD_CLOSE_BLOCKED: { httpStatus: 409, exitCode: 1 },
  E_FX_RATE_MISSING: { httpStatus: 404, exitCode: 1 },
  E_BANK_IMPORT_INVALID: { httpStatus: 422, exitCode: 1 },
  E_RECONCILIATION_MISMATCH: { httpStatus: 409, exitCode: 1 },
  E_BRANDING_INVALID: { httpStatus: 422, exitCode: 1 },
  E_SVG: { httpStatus: 422, exitCode: 1 },
  E_MODULE_DISABLED: { httpStatus: 503, exitCode: 1 },
  E_MODULE_DEPENDENCY_BLOCKED: { httpStatus: 409, exitCode: 1 },
  E_SERVICE_AUTH_FAILED: { httpStatus: 401, exitCode: 3 },
  E_OUTBOX_DEAD_LETTER: { httpStatus: 409, exitCode: 1 },
  E_CAPABILITY_DENIED: { httpStatus: 403, exitCode: 3 },
  E_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_INVENTORY_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_INVENTORY_INSUFFICIENT_STOCK: { httpStatus: 409, exitCode: 1 },
  E_INVENTORY_SERIAL_CONFLICT: { httpStatus: 409, exitCode: 1 },
  E_INVENTORY_IMMUTABLE: { httpStatus: 409, exitCode: 1 },
  E_PAYROLL_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_PAYROLL_INVALID_STATE: { httpStatus: 409, exitCode: 1 },
  E_PAYROLL_SOD_VIOLATION: { httpStatus: 403, exitCode: 3 },
  E_PAYROLL_NEGATIVE_NET: { httpStatus: 422, exitCode: 1 },
  E_PAYROLL_INVALID_BANK: { httpStatus: 422, exitCode: 1 },
  E_PAYROLL_UNSUPPORTED_SCENARIO: { httpStatus: 422, exitCode: 1 },
  E_SCHEMA_MIGRATION_CONFLICT: { httpStatus: 409, exitCode: 1 },
  E_SCHEMA_INCOMPATIBLE: { httpStatus: 409, exitCode: 1 },
  E_VERTICAL_UNTRUSTED_PATH: { httpStatus: 400, exitCode: 2 },
  E_VERTICAL_MANIFEST: { httpStatus: 422, exitCode: 1 },
  E_PII_KEY_CONFIG: { httpStatus: 500, exitCode: 1 },
  E_PROJECT_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_PROJECT_INVALID_STATE: { httpStatus: 409, exitCode: 1 },
  E_PROJECT_ALREADY_BILLED: { httpStatus: 409, exitCode: 1 },
  E_COMMISSION_ALREADY_PAID: { httpStatus: 409, exitCode: 1 },
  E_CLI_FAILED: { httpStatus: 500, exitCode: 1 },
};

export class AccountingError extends Error {
  readonly code: AccountingErrorCode;
  readonly httpStatus: number;
  readonly exitCode: number;
  readonly details?: unknown;

  constructor(code: AccountingErrorCode, message: string, details?: unknown, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions);
    this.name = "AccountingError";
    this.code = code;
    const meta = ERROR_META[code] ?? ERROR_META.E_CLI_FAILED;
    this.httpStatus = meta.httpStatus;
    this.exitCode = meta.exitCode;
    if (details !== undefined) this.details = details;
  }

  /**
   * Cross-package structural recognition for optional modules that build
   * before host-node and therefore carry a mirrored AccountingError contract.
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const record = value as {
      name?: unknown;
      code?: unknown;
      httpStatus?: unknown;
      exitCode?: unknown;
    };
    return (
      record.name === "AccountingError" &&
      typeof record.code === "string" &&
      record.code.startsWith("E_") &&
      typeof record.httpStatus === "number" &&
      typeof record.exitCode === "number"
    );
  }
}

export function asAccountingError(error: unknown, fallbackCode: AccountingErrorCode = "E_CLI_FAILED"): AccountingError {
  if (error instanceof AccountingError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (error && typeof error === "object" && "code" in error) {
    const rawCode = String((error as { code?: unknown }).code ?? "");
    if (rawCode === "CONFLICT") return new AccountingError("E_CONFLICT", message, undefined, { cause: error });
    if (rawCode in ERROR_META) {
      return new AccountingError(rawCode as AccountingErrorCode, message, undefined, { cause: error });
    }
  }
  return new AccountingError(fallbackCode, message, undefined, { cause: error });
}

export function apiErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function apiErrorCode(error: unknown, fallback: string = "E_CLI_FAILED"): string {
  if (error instanceof AccountingError) return error.code;
  if (error && typeof error === "object" && "code" in error) {
    const raw = (error as { code?: unknown }).code;
    if (typeof raw === "string" && raw.startsWith("E_")) return raw;
  }
  return fallback;
}
