// SPDX-License-Identifier: MIT
// Multi-year payroll tax-table registry (2026 + 2027), fail-closed snapshot
// provenance and default tax-year resolution for route/report callers.

import { AccountingError } from "./errors.js";
import {
  TAX_TABLES_2026,
  deepFreeze,
  type LDR_R1306_2026,
  type PUB15T_2026,
} from "./tax-tables-2026.js";
import {
  TAX_TABLES_2027,
  LDR_R1306_2027,
  PUB15T_2027,
} from "./tax-tables-2027.js";

export const SUPPORTED_TAX_YEARS = Object.freeze([2026, 2027] as const);
export type SupportedTaxYear = (typeof SUPPORTED_TAX_YEARS)[number];

export type TaxYearTables = typeof TAX_TABLES_2026 | typeof TAX_TABLES_2027;
export type FederalWithholdingTables = typeof PUB15T_2026 | typeof PUB15T_2027;
export type LouisianaTaxTables = typeof LDR_R1306_2026 | typeof LDR_R1306_2027;

export function getTaxTablesForYear(taxYear: number): TaxYearTables {
  const year = Number(taxYear);
  if (year === 2026) return TAX_TABLES_2026;
  if (year === 2027) return TAX_TABLES_2027;
  throw new AccountingError(
    "E_PAYROLL_UNSUPPORTED_SCENARIO",
    `unsupported tax year ${String(taxYear)}`,
    { taxYear, supported: SUPPORTED_TAX_YEARS },
  );
}

/** Current UTC year when supported; otherwise the closest supported year. */
export function defaultSupportedTaxYear(now: Date = new Date()): number {
  const year = now.getUTCFullYear();
  if ((SUPPORTED_TAX_YEARS as readonly number[]).includes(year)) return year;
  let previous: number | null = null;
  for (const supported of SUPPORTED_TAX_YEARS) {
    if (supported <= year) previous = supported;
  }
  return previous ?? SUPPORTED_TAX_YEARS[0];
}

export interface TaxParamsSnapshot {
  readonly schema: "sure-accounting-payroll-tax-snapshot/1";
  readonly taxRuleVersion: string;
  readonly taxYear: number;
  readonly generatedAt?: string;
  readonly sutaRateBps?: number;
  readonly federal: FederalWithholdingTables;
  readonly federalIncomeTaxBrackets: TaxYearTables["federalIncomeTaxBrackets"];
  readonly federalStandardDeduction: TaxYearTables["federalStandardDeduction"];
  readonly louisiana: LouisianaTaxTables;
  readonly fica: TaxYearTables["fica"];
  readonly futa: TaxYearTables["futa"];
  readonly suta: Omit<TaxYearTables["suta"], "defaultRateBps"> & {
    readonly defaultRateBps: number;
    readonly rateBps?: number;
  };
  readonly flsa: TaxYearTables["flsa"];
}

export function createTaxParamsSnapshot(
  options: {
    readonly taxYear?: number;
    readonly generatedAt?: string;
    readonly sutaRateBps?: number;
  } = {},
): TaxParamsSnapshot {
  const taxYear = options.taxYear === undefined ? 2026 : Number(options.taxYear);
  const tables = getTaxTablesForYear(taxYear);
  let suta: TaxParamsSnapshot["suta"] = tables.suta;
  if (options.sutaRateBps !== undefined) {
    if (
      !Number.isInteger(options.sutaRateBps) ||
      options.sutaRateBps < 0 ||
      options.sutaRateBps > 10000
    ) {
      throw new AccountingError("E_CLI_ARGS", "sutaRateBps must be an integer between 0 and 10000");
    }
    suta = deepFreeze({
      ...tables.suta,
      defaultRateBps: options.sutaRateBps,
      rateBps: options.sutaRateBps,
    }) as TaxParamsSnapshot["suta"];
  }
  const snapshot: TaxParamsSnapshot = {
    schema: "sure-accounting-payroll-tax-snapshot/1",
    taxRuleVersion: tables.taxRuleVersion,
    taxYear: tables.taxYear,
    ...(options.generatedAt ? { generatedAt: options.generatedAt } : {}),
    ...(options.sutaRateBps !== undefined ? { sutaRateBps: options.sutaRateBps } : {}),
    federal: tables.federal,
    federalIncomeTaxBrackets: tables.federalIncomeTaxBrackets,
    federalStandardDeduction: tables.federalStandardDeduction,
    louisiana: tables.louisiana,
    fica: tables.fica,
    futa: tables.futa,
    suta,
    flsa: tables.flsa,
  };
  return deepFreeze(snapshot);
}

export const buildTaxParamsSnapshot = createTaxParamsSnapshot;
