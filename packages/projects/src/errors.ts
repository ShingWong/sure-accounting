// SPDX-License-Identifier: MIT
// Stable error type for the optional projects package. Optional packages are
// built before host-node, so this class mirrors host-node's AccountingError
// contract and cross-recognizes it through Symbol.hasInstance.

export type ProjectsErrorCode =
  | "E_CLI_ARGS"
  | "E_CLI_UNSUPPORTED"
  | "E_NUMERIC_OVERFLOW"
  | "E_UNBALANCED_TX"
  | "E_PLACEHOLDER_ACCOUNT"
  | "E_ACCOUNT_ARCHIVED"
  | "E_TX_IMMUTABLE"
  | "E_PERIOD_CLOSED"
  | "E_TX_NOT_FOUND"
  | "E_ACCOUNT_NOT_FOUND"
  | "E_COMPANY_NOT_FOUND"
  | "E_CONFLICT"
  | "E_AUTH_UNAUTHENTICATED"
  | "E_AUTH_DENIED"
  | "E_MFA_REQUIRED"
  | "E_MODULE_DISABLED"
  | "E_MODULE_DEPENDENCY_BLOCKED"
  | "E_INVENTORY_NOT_FOUND"
  | "E_INVENTORY_INSUFFICIENT_STOCK"
  | "E_INVENTORY_SERIAL_CONFLICT"
  | "E_INVENTORY_IMMUTABLE"
  | "E_PROJECT_NOT_FOUND"
  | "E_PROJECT_INVALID_STATE"
  | "E_PROJECT_ALREADY_BILLED"
  | "E_COMMISSION_ALREADY_PAID"
  | "E_PAYROLL_NOT_FOUND"
  | "E_PAYROLL_INVALID_STATE"
  | "E_PAYROLL_SOD_VIOLATION"
  | "E_PAYROLL_NEGATIVE_NET"
  | "E_PAYROLL_INVALID_BANK"
  | "E_PAYROLL_UNSUPPORTED_SCENARIO"
  | "E_PII_KEY_CONFIG"
  | "E_SUBLEDGER_NOT_FOUND"
  | "E_REPORT_GUARD"
  | "E_CLI_FAILED";

interface ErrorMeta {
  httpStatus: number;
  exitCode: number;
}

const ERROR_META: Record<ProjectsErrorCode, ErrorMeta> = {
  E_CLI_ARGS: { httpStatus: 0, exitCode: 2 },
  E_CLI_UNSUPPORTED: { httpStatus: 0, exitCode: 2 },
  E_NUMERIC_OVERFLOW: { httpStatus: 400, exitCode: 1 },
  E_UNBALANCED_TX: { httpStatus: 422, exitCode: 1 },
  E_PLACEHOLDER_ACCOUNT: { httpStatus: 422, exitCode: 1 },
  E_ACCOUNT_ARCHIVED: { httpStatus: 422, exitCode: 1 },
  E_TX_IMMUTABLE: { httpStatus: 409, exitCode: 1 },
  E_PERIOD_CLOSED: { httpStatus: 409, exitCode: 1 },
  E_TX_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_ACCOUNT_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_COMPANY_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_CONFLICT: { httpStatus: 409, exitCode: 4 },
  E_AUTH_UNAUTHENTICATED: { httpStatus: 401, exitCode: 3 },
  E_AUTH_DENIED: { httpStatus: 403, exitCode: 3 },
  E_MFA_REQUIRED: { httpStatus: 401, exitCode: 3 },
  E_MODULE_DISABLED: { httpStatus: 503, exitCode: 1 },
  E_MODULE_DEPENDENCY_BLOCKED: { httpStatus: 409, exitCode: 1 },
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
  E_PII_KEY_CONFIG: { httpStatus: 500, exitCode: 1 },
  E_PROJECT_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_PROJECT_INVALID_STATE: { httpStatus: 409, exitCode: 1 },
  E_PROJECT_ALREADY_BILLED: { httpStatus: 409, exitCode: 1 },
  E_COMMISSION_ALREADY_PAID: { httpStatus: 409, exitCode: 1 },
  E_SUBLEDGER_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_REPORT_GUARD: { httpStatus: 500, exitCode: 1 },
  E_CLI_FAILED: { httpStatus: 500, exitCode: 1 },
};

export class AccountingError extends Error {
  readonly code: ProjectsErrorCode;
  readonly httpStatus: number;
  readonly exitCode: number;
  readonly details?: unknown;

  constructor(
    code: ProjectsErrorCode,
    message: string,
    details?: unknown,
    options?: { cause?: unknown },
  ) {
    super(message, options as ErrorOptions);
    this.name = "AccountingError";
    this.code = code;
    const meta = ERROR_META[code] ?? ERROR_META.E_CLI_FAILED;
    this.httpStatus = meta.httpStatus;
    this.exitCode = meta.exitCode;
    if (details !== undefined) this.details = details;
  }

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

export function asPayrollError(error: unknown, fallback: ProjectsErrorCode = "E_CLI_FAILED"): AccountingError {
  if (error instanceof AccountingError) return error;
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    if (code in ERROR_META) {
      const message = error instanceof Error ? error.message : String(error);
      return new AccountingError(code as ProjectsErrorCode, message, undefined, { cause: error });
    }
  }
  return new AccountingError(
    fallback,
    error instanceof Error ? error.message : String(error),
    undefined,
    { cause: error },
  );
}
