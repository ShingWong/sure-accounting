// SPDX-License-Identifier: MIT
// Stable public report errors. Codes match docs/ERRORS.md and carry the HTTP
// status / CLI exit code consumed by the host server and CLI.

export type ReportErrorCode =
  | "E_CLI_ARGS"
  | "E_COMPANY_NOT_FOUND"
  | "E_ACCOUNT_NOT_FOUND"
  | "E_PERIOD_NOT_FOUND"
  | "E_REPORT_GUARD"
  | "E_REPORT_NUMERIC"
  | "E_SUBLEDGER_NOT_FOUND";

const META: Record<ReportErrorCode, { httpStatus: number; exitCode: number }> = {
  E_CLI_ARGS: { httpStatus: 400, exitCode: 2 },
  E_COMPANY_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_ACCOUNT_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_PERIOD_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
  E_REPORT_GUARD: { httpStatus: 500, exitCode: 1 },
  E_REPORT_NUMERIC: { httpStatus: 500, exitCode: 1 },
  E_SUBLEDGER_NOT_FOUND: { httpStatus: 404, exitCode: 1 },
};

export class ReportError extends Error {
  readonly code: ReportErrorCode;
  readonly httpStatus: number;
  readonly exitCode: number;
  readonly details?: unknown;
  /** Present when a sure-document closed-grammar guard failed (E_GUARD). */
  readonly guardCode?: string;

  constructor(code: ReportErrorCode, message: string, details?: unknown, guardCode?: string) {
    super(message);
    this.name = "ReportError";
    this.code = code;
    const meta = META[code];
    this.httpStatus = meta.httpStatus;
    this.exitCode = meta.exitCode;
    if (details !== undefined) this.details = details;
    if (guardCode) this.guardCode = guardCode;
  }
}

/** Wrap a sure-document guard failure (E_GUARD) as the public report code. */
export function reportGuardError(rule: string, message: string, details?: unknown): ReportError {
  return new ReportError(
    "E_REPORT_GUARD",
    `E_GUARD: ${message}`,
    { ...(details && typeof details === "object" ? details : {}), guard: "E_GUARD", rule },
    "E_GUARD",
  );
}
