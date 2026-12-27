// SPDX-License-Identifier: MIT
// Controlled-preview 2026-2027 federal/Louisiana payroll calculation engine.
// Exact BigInt rational arithmetic, deterministic deduction priority,
// FLSA tipped make-up/overtime floors, IRC §45B informational tip credit,
// FICA/FUTA/SUTA caps and Solo SE flat estimate. Unsupported scenarios fail
// closed with 422 E_PAYROLL_UNSUPPORTED_SCENARIO.

import { AccountingError } from "./errors.js";
import {
  ONE,
  ZERO,
  add,
  ceilCents,
  compare,
  div,
  equal,
  minRat,
  mul,
  neg,
  parseNonNegativeRat,
  parsePositiveRat,
  parseRat,
  roundHalfEvenCents,
  sub,
  wireRat,
  type Rat,
} from "./rational.js";
import {
  TAX_YEAR,
  type PercentageMethodRow,
} from "./tax-tables-2026.js";
import {
  SUPPORTED_TAX_YEARS,
  createTaxParamsSnapshot,
  getTaxTablesForYear,
  type TaxParamsSnapshot,
  type TaxYearTables,
} from "./tax-tables.js";


type RawRecord = Record<string, unknown>;

function asRecord(value: unknown): RawRecord {
  return value && typeof value === "object" ? (value as RawRecord) : {};
}

function readField(value: unknown, camel: string, snake?: string): unknown {
  const record = asRecord(value);
  if (record[camel] !== undefined) return record[camel];
  if (snake && record[snake] !== undefined) return record[snake];
  return undefined;
}

function readLineField(input: PayrollLineInput, camel: string, snake?: string): unknown {
  const top = readField(input, camel, snake);
  if (top !== undefined) return top;
  return readField(input.employee, camel, snake);
}

interface ResolvedTaxScope {
  readonly taxYear: number;
  readonly taxRuleVersion: string;
  readonly tables: TaxYearTables;
}

function resolveTaxScopeValues(rawYear: unknown, rawVersion: unknown): ResolvedTaxScope {
  const taxYear = Number(rawYear ?? TAX_YEAR);
  if (!Number.isInteger(taxYear)) {
    unsupported(`unsupported tax year ${String(rawYear)}`, {
      taxYear: rawYear,
      supported: SUPPORTED_TAX_YEARS,
    });
  }
  const tables = getTaxTablesForYear(taxYear);
  const taxRuleVersion =
    rawVersion === undefined || rawVersion === null
      ? tables.taxRuleVersion
      : String(rawVersion);
  if (taxRuleVersion !== tables.taxRuleVersion) {
    unsupported(`unsupported tax_rule_version "${taxRuleVersion}"`, {
      taxRuleVersion,
      supported: tables.taxRuleVersion,
      taxYear,
    });
  }
  return { taxYear, taxRuleVersion: tables.taxRuleVersion, tables };
}

export type FilingStatus = "single" | "married_joint" | "head_of_household" | "none";
export type PayType = "salary" | "hourly" | "tipped";
export type PayrollFrequency = "weekly" | "biweekly" | "semimonthly" | "monthly";
export type DeductionCategory =
  | "401k_trad"
  | "401k_roth"
  | "sec125_health"
  | "hsa"
  | "garnishment"
  | "other";
export type TaxCode =
  | "FED_FIT"
  | "FED_SS_EE"
  | "FED_SS_ER"
  | "FED_MED_EE"
  | "FED_MED_ADDL"
  | "FED_MED_ER"
  | "FED_FUTA"
  | "LA_SIT"
  | "LA_SUTA";

const FILING_STATUSES: readonly FilingStatus[] = [
  "single",
  "married_joint",
  "head_of_household",
  "none",
];
const PAY_TYPES: readonly PayType[] = ["salary", "hourly", "tipped"];
const FREQUENCY_PERIODS: Record<PayrollFrequency, number> = {
  weekly: 52,
  biweekly: 26,
  semimonthly: 24,
  monthly: 12,
};
const DEDUCTION_CATEGORIES: readonly DeductionCategory[] = [
  "401k_trad",
  "401k_roth",
  "sec125_health",
  "hsa",
  "garnishment",
  "other",
];
const TAX_CODES: readonly TaxCode[] = [
  "FED_FIT",
  "FED_SS_EE",
  "FED_SS_ER",
  "FED_MED_EE",
  "FED_MED_ADDL",
  "FED_MED_ER",
  "FED_FUTA",
  "LA_SIT",
  "LA_SUTA",
];

export function calculateFederalIncomeTax(input: {
  readonly wagesPerPeriod: unknown;
  readonly periodsPerYear: number;
  readonly filingStatus?: FilingStatus | string;
  readonly step2Higher?: boolean;
  readonly step3Dependents?: unknown;
  readonly step4aOtherIncome?: unknown;
  readonly step4bDeductions?: unknown;
  readonly extraWithholding?: unknown;
  readonly taxYear?: number;
}): {
  readonly withholding: Rat;
  readonly annualizedWages: Rat;
  readonly adjustedAnnualWage: Rat;
  readonly tentativeAnnual: Rat;
  readonly tentativeWithholding: Rat;
  readonly creditPerPeriod: Rat;
  readonly withholdingBeforeExtra: Rat;
  readonly extraWithholding: Rat;
  readonly filingStatus: FilingStatus;
  readonly step2Higher: boolean;
} {
  const periods = assertPeriodsPerYear(input.periodsPerYear);
  const tables = getTaxTablesForYear(Number(input.taxYear ?? TAX_YEAR));
  const filingStatus = parseFilingStatus(input.filingStatus ?? "single", "filingStatus");
  const step2Higher = input.step2Higher === true;
  const wages = parseNonNegativeRat(input.wagesPerPeriod, "wagesPerPeriod");
  const step4a = parseNonNegativeRat(input.step4aOtherIncome ?? 0, "w4Step4aOtherIncome");
  const step4b = parseNonNegativeRat(input.step4bDeductions ?? 0, "w4Step4bDeductions");
  const step3 = parseNonNegativeRat(input.step3Dependents ?? 0, "w4Step3Dependents");
  const extra = parseNonNegativeRat(input.extraWithholding ?? 0, "extraWithholding");
  const periodsRat = parseRat(String(periods), "periodsPerYear");
  const annualizedWages = mul(wages, periodsRat, "annualized wages");
  const line1e = add(annualizedWages, step4a, "W-4 line 1e");
  const line1g = step2Higher
    ? parseNonNegativeRat(tables.federal.worksheet1A.step2Deduction, "line 1g")
    : parseNonNegativeRat(
        filingStatus === "married_joint"
          ? tables.federal.worksheet1A.noStep2DeductionMarriedJoint
          : tables.federal.worksheet1A.noStep2DeductionOther,
        "line 1g",
      );
  const line1h = add(step4b, line1g, "W-4 line 1h");
  const adjustedAnnualWage = zeroFloor(sub(line1e, line1h, "W-4 line 1i"));
  const tableStatus = filingStatus === "none" ? "single" : filingStatus;
  const schedule = step2Higher ? tables.federal.tables.step2 : tables.federal.tables.standard;
  const rows = schedule[tableStatus];
  const bracket = selectPercentageRow(rows, adjustedAnnualWage, step2Higher, tableStatus);
  const tentativeAnnual = add(
    parseRat(bracket.base, "bracket base"),
    mul(
      parseRat(bracket.rate, "bracket rate"),
      sub(adjustedAnnualWage, parseRat(bracket.exceeds, "bracket exceeds"), "bracket excess"),
      "bracket tax",
    ),
    "tentative annual tax",
  );
  const tentativeWithholding = div(tentativeAnnual, periodsRat, "tentative withholding");
  const creditPerPeriod = div(step3, periodsRat, "W-4 credit per period");
  const withholdingBeforeExtra = zeroFloor(
    sub(tentativeWithholding, creditPerPeriod, "withholding after credits"),
  );
  const total = roundHalfEvenCents(add(withholdingBeforeExtra, extra, "withholding before rounding"));
  return {
    withholding: total,
    annualizedWages,
    adjustedAnnualWage,
    tentativeAnnual,
    tentativeWithholding,
    creditPerPeriod,
    withholdingBeforeExtra,
    extraWithholding: extra,
    filingStatus,
    step2Higher,
  };
}

export function calculateLouisianaWithholding(input: {
  readonly wagesPerPeriod: unknown;
  readonly periodsPerYear: number;
  readonly filingStatus?: FilingStatus | string;
  readonly taxYear?: number;
}): {
  readonly withholding: Rat;
  readonly standardDeduction: Rat;
  readonly standardDeductionPerPeriod: Rat;
  readonly taxableWages: Rat;
  readonly rate: Rat;
  readonly filingStatus: FilingStatus;
} {
  const periods = assertPeriodsPerYear(input.periodsPerYear);
  const tables = getTaxTablesForYear(Number(input.taxYear ?? TAX_YEAR));
  const filingStatus = parseFilingStatus(input.filingStatus ?? "single", "laFilingStatus");
  const wages = parseNonNegativeRat(input.wagesPerPeriod, "wagesPerPeriod");
  const standardDeduction = parseNonNegativeRat(
    tables.louisiana.standardDeductions[filingStatus],
    "LA standard deduction",
  );
  const standardDeductionPerPeriod = div(
    standardDeduction,
    parseRat(String(periods), "periodsPerYear"),
    "LA standard deduction per period",
  );
  const taxableWages = zeroFloor(sub(wages, standardDeductionPerPeriod, "LA taxable wages"));
  const rate = parseRat(tables.louisiana.employerWithholdingRate, "LA withholding rate");
  const withholding = roundHalfEvenCents(mul(taxableWages, rate, "LA withholding"));
  return {
    withholding,
    standardDeduction,
    standardDeductionPerPeriod,
    taxableWages,
    rate,
    filingStatus,
  };
}

export interface DeductionPlanDefinition {
  readonly id?: string;
  readonly code?: string;
  readonly name?: string;
  readonly category: DeductionCategory | string;
  readonly priorityOrder?: number;
  readonly exemptFit?: boolean;
  readonly exemptFica?: boolean;
  readonly exemptLa?: boolean;
  readonly employerMatchBps?: number;
  readonly employerMatchCapBps?: number;
  readonly annualLimit?: unknown;
  readonly annualLimitNum?: unknown;
  readonly annualLimitDenom?: unknown;
  readonly active?: boolean;
  readonly garnishmentType?: string;
  readonly childSupport?: boolean;
  readonly irsLevy?: boolean;
  readonly multiTier?: boolean;
}

export interface PayrollDeductionInput extends DeductionPlanDefinition {
  readonly mode: "percent" | "fixed" | string;
  /** For mode "percent", value is expressed in percent points (6 = 6%). */
  readonly value: unknown;
  readonly ytdContribution?: unknown;
  readonly priorYtdContribution?: unknown;
  readonly plan?: DeductionPlanDefinition;
}

export interface PayrollEmployeeInput {
  readonly id?: string;
  readonly empNo?: string;
  readonly fullName?: string;
  readonly payType: PayType | string;
  readonly flsaExempt?: boolean;
  readonly rate: unknown;
  readonly workState?: string;
  readonly paymentMethod?: string;
  readonly filingStatus?: FilingStatus | string;
  readonly w4Step2Higher?: boolean;
  readonly w4Step3Dependents?: unknown;
  readonly w4Step4aOtherIncome?: unknown;
  readonly w4Step4bDeductions?: unknown;
  readonly extraWithholding?: unknown;
  readonly laFilingStatus?: FilingStatus | string;
  readonly deductions?: readonly PayrollDeductionInput[];
  readonly commissionPlanBps?: number;
}

export interface YtdContext {
  readonly gross?: unknown;
  readonly grossWages?: unknown;
  readonly fitWages?: unknown;
  readonly taxableWages?: unknown;
  readonly ssWages?: unknown;
  readonly ficaWages?: unknown;
  readonly medicareWages?: unknown;
  readonly additionalMedicareWages?: unknown;
  readonly futaWages?: unknown;
  readonly sutaWages?: unknown;
  readonly laWages?: unknown;
  readonly stateWages?: unknown;
  readonly traditional401k?: unknown;
  readonly ytd401kTrad?: unknown;
}

export interface PayrollLineInput {
  readonly employee?: PayrollEmployeeInput;
  readonly payType?: PayType | string;
  readonly flsaExempt?: boolean;
  readonly rate?: unknown;
  readonly workState?: string;
  readonly paymentMethod?: string;
  readonly filingStatus?: FilingStatus | string;
  readonly w4Step2Higher?: boolean;
  readonly w4Step3Dependents?: unknown;
  readonly w4Step4aOtherIncome?: unknown;
  readonly w4Step4bDeductions?: unknown;
  readonly extraWithholding?: unknown;
  readonly laFilingStatus?: FilingStatus | string;
  readonly deductions?: readonly PayrollDeductionInput[];
  readonly regularHours?: unknown;
  readonly otHours?: unknown;
  readonly dtHours?: unknown;
  readonly cashTips?: unknown;
  readonly chargedTips?: unknown;
  readonly regularPay?: unknown;
  readonly bonus?: unknown;
  readonly commission?: unknown;
  readonly reimbursement?: unknown;
  readonly frequency?: PayrollFrequency | string;
  readonly periodsPerYear?: number;
  readonly priorYtd?: YtdContext;
  readonly ytd?: YtdContext;
  readonly sutaRateBps?: number;
  readonly taxRuleVersion?: string;
  readonly taxYear?: number;
  readonly currency?: string;
  readonly currencyCode?: string;
  readonly localWageTax?: boolean;
  readonly municipalWageTax?: boolean;
  readonly localIncomeTax?: boolean;
  readonly nra?: boolean;
  readonly nonResidentAlien?: boolean;
  readonly statutoryEmployee?: boolean;
  readonly multiState?: boolean;
  readonly multiStateReciprocity?: boolean;
  readonly workStates?: readonly string[];
  readonly reciprocityState?: string;
  readonly multiRateBlended?: boolean;
  readonly blendedRegularRate?: unknown;
  readonly overtimeRateMode?: string;
  readonly overtimeRates?: unknown;
  readonly amendedPayroll?: boolean;
  readonly priorPeriodAmendment?: boolean;
  readonly filing941X?: boolean;
  readonly childSupport?: boolean;
  readonly irsLevy?: boolean;
  readonly taxLevy?: boolean;
  readonly garnishmentType?: string;
}

export interface PayrollDeductionResult {
  readonly sequence: number;
  readonly tier: number;
  readonly code: string;
  readonly name?: string;
  readonly category: DeductionCategory;
  readonly mode: "percent" | "fixed";
  readonly amount: Rat;
  readonly exemptFit: boolean;
  readonly exemptFica: boolean;
  readonly exemptLa: boolean;
  readonly employerMatch: Rat;
  readonly annualLimit?: Rat;
}

export interface PayrollTaxLineResult {
  readonly taxCode: TaxCode;
  readonly payer: "employee" | "employer";
  readonly taxableWages: Rat;
  readonly priorYtdWages: Rat;
  readonly taxAmount: Rat;
}

export interface PayrollLineResult {
  readonly taxRuleVersion: string;
  readonly taxYear: number;
  readonly periodsPerYear: number;
  readonly frequency?: PayrollFrequency;
  readonly employeeId?: string;
  readonly regularHours: Rat;
  readonly otHours: Rat;
  readonly dtHours: Rat;
  readonly cashTips: Rat;
  readonly chargedTips: Rat;
  readonly regularPay: Rat;
  readonly overtimePay: Rat;
  readonly doubleTimePay: Rat;
  readonly tips: Rat;
  readonly tipMakeup: Rat;
  readonly ficaTipCredit: Rat;
  readonly ficaTipCreditNote: string;
  readonly tippedOvertimeRate: Rat;
  readonly tippedDoubleTimeRate: Rat;
  readonly bonus: Rat;
  readonly commission: Rat;
  readonly reimbursement: Rat;
  readonly gross: Rat;
  readonly pretaxDed: Rat;
  readonly posttaxDed: Rat;
  readonly totalDeductions: Rat;
  readonly eeTax: Rat;
  readonly erTax: Rat;
  readonly erBenefit: Rat;
  readonly net: Rat;
  readonly taxableFit: Rat;
  readonly taxableLa: Rat;
  readonly taxableFica: Rat;
  readonly ytdGross: Rat;
  readonly deductions: readonly PayrollDeductionResult[];
  readonly taxLines: readonly PayrollTaxLineResult[];
  readonly withholdingOrder: readonly string[];
}

interface NormalizedYtd {
  gross: Rat;
  fitWages: Rat;
  ssWages: Rat;
  medicareWages: Rat;
  additionalMedicareWages: Rat;
  futaWages: Rat;
  sutaWages: Rat;
  laWages: Rat;
  traditional401k: Rat;
}

function assertPeriodsPerYear(value: number): number {
  if (!Number.isInteger(value) || value <= 0 || value > 366) {
    throw new AccountingError("E_CLI_ARGS", "periodsPerYear must be a positive integer");
  }
  return value;
}

function parseFilingStatus(value: unknown, label: string): FilingStatus {
  if (typeof value !== "string" || !(FILING_STATUSES as readonly string[]).includes(value)) {
    throw new AccountingError(
      "E_CLI_ARGS",
      `${label} must be one of: ${FILING_STATUSES.join(", ")}`,
    );
  }
  return value as FilingStatus;
}

function parsePayType(value: unknown): PayType {
  if (typeof value !== "string" || !(PAY_TYPES as readonly string[]).includes(value)) {
    throw new AccountingError("E_CLI_ARGS", `payType must be one of: ${PAY_TYPES.join(", ")}`);
  }
  return value as PayType;
}

function parseDeductionCategory(value: unknown): DeductionCategory {
  if (
    typeof value !== "string" ||
    !(DEDUCTION_CATEGORIES as readonly string[]).includes(value)
  ) {
    throw new AccountingError(
      "E_CLI_ARGS",
      `deduction category must be one of: ${DEDUCTION_CATEGORIES.join(", ")}`,
    );
  }
  return value as DeductionCategory;
}

function assertPeriodsMatchFrequency(input: {
  readonly frequency?: string;
  readonly periodsPerYear?: number;
}): { frequency?: PayrollFrequency; periodsPerYear: number } {
  let frequency: PayrollFrequency | undefined;
  if (input.frequency !== undefined) {
    if (
      typeof input.frequency !== "string" ||
      !(Object.keys(FREQUENCY_PERIODS) as string[]).includes(input.frequency)
    ) {
      throw new AccountingError(
        "E_CLI_ARGS",
        `frequency must be one of: ${Object.keys(FREQUENCY_PERIODS).join(", ")}`,
      );
    }
    frequency = input.frequency as PayrollFrequency;
  }
  if (input.periodsPerYear !== undefined) {
    const periods = assertPeriodsPerYear(input.periodsPerYear);
    if (frequency && FREQUENCY_PERIODS[frequency] !== periods) {
      throw new AccountingError(
        "E_CLI_ARGS",
        `periodsPerYear ${periods} does not match frequency "${frequency}"`,
      );
    }
    return frequency ? { frequency, periodsPerYear: periods } : { periodsPerYear: periods };
  }
  if (frequency) return { frequency, periodsPerYear: FREQUENCY_PERIODS[frequency] };
  return { periodsPerYear: 26 };
}

function zeroFloor(value: Rat): Rat {
  return value.num < 0n ? ZERO : value;
}

function maxRat(a: Rat, b: Rat): Rat {
  return compare(a, b) >= 0 ? a : b;
}

function unsupported(message: string, details?: Record<string, unknown>): never {
  throw new AccountingError("E_PAYROLL_UNSUPPORTED_SCENARIO", message, details);
}

function selectPercentageRow(
  rows: readonly PercentageMethodRow[],
  amount: Rat,
  step2Higher: boolean,
  filingStatus: string,
): PercentageMethodRow {
  for (const row of rows) {
    const atLeast = parseRat(row.atLeast, "row atLeast");
    if (compare(amount, atLeast) < 0) continue;
    if (row.butLess !== null) {
      const butLess = parseRat(row.butLess, "row butLess");
      if (compare(amount, butLess) >= 0) continue;
    }
    return row;
  }
  void step2Higher;
  void filingStatus;
  return rows[rows.length - 1]!;
}

function normalizeYtd(context: YtdContext | undefined): NormalizedYtd {
  const ctx = asRecord(context);
  const gross =
    parseOptionalYtd(readField(ctx, "gross", "gross_wages") ?? readField(ctx, "grossWages"), "ytd.gross") ??
    ZERO;
  const fica = parseOptionalYtd(readField(ctx, "ficaWages", "fica_wages"), "ytd.ficaWages");
  const ss = parseOptionalYtd(readField(ctx, "ssWages", "ss_wages"), "ytd.ssWages");
  const medicare = parseOptionalYtd(readField(ctx, "medicareWages", "medicare_wages"), "ytd.medicareWages");
  const additional = parseOptionalYtd(
    readField(ctx, "additionalMedicareWages", "additional_medicare_wages"),
    "ytd.additionalMedicareWages",
  );
  const futa = parseOptionalYtd(readField(ctx, "futaWages", "futa_wages"), "ytd.futaWages");
  const suta = parseOptionalYtd(readField(ctx, "sutaWages", "suta_wages"), "ytd.sutaWages");
  return {
    gross,
    fitWages:
      parseOptionalYtd(
        readField(ctx, "fitWages", "fit_wages") ?? readField(ctx, "taxableWages", "taxable_wages"),
        "ytd.fitWages",
      ) ?? gross,
    ssWages: ss ?? fica ?? gross,
    medicareWages: medicare ?? fica ?? gross,
    additionalMedicareWages: additional ?? medicare ?? fica ?? gross,
    futaWages: futa ?? ss ?? fica ?? gross,
    sutaWages: suta ?? ss ?? fica ?? gross,
    laWages:
      parseOptionalYtd(readField(ctx, "laWages", "la_wages") ?? readField(ctx, "stateWages", "state_wages"), "ytd.laWages") ??
      gross,
    traditional401k:
      parseOptionalYtd(
        readField(ctx, "traditional401k", "traditional_401k") ??
          readField(ctx, "ytd401kTrad", "ytd_401k_trad"),
        "ytd.traditional401k",
      ) ?? ZERO,
  };
}

function parseOptionalYtd(value: unknown, label: string): Rat | null {
  if (value === undefined || value === null) return null;
  return parseNonNegativeRat(value, label);
}

function addYtd(a: NormalizedYtd, b: NormalizedYtd): NormalizedYtd {
  return {
    gross: add(a.gross, b.gross, "ytd gross"),
    fitWages: add(a.fitWages, b.fitWages, "ytd fit wages"),
    ssWages: add(a.ssWages, b.ssWages, "ytd ss wages"),
    medicareWages: add(a.medicareWages, b.medicareWages, "ytd medicare wages"),
    additionalMedicareWages: add(
      a.additionalMedicareWages,
      b.additionalMedicareWages,
      "ytd additional medicare wages",
    ),
    futaWages: add(a.futaWages, b.futaWages, "ytd futa wages"),
    sutaWages: add(a.sutaWages, b.sutaWages, "ytd suta wages"),
    laWages: add(a.laWages, b.laWages, "ytd la wages"),
    traditional401k: add(a.traditional401k, b.traditional401k, "ytd 401k"),
  };
}

function ytdToContext(ytd: NormalizedYtd): YtdContext {
  return {
    gross: ytd.gross,
    fitWages: ytd.fitWages,
    ssWages: ytd.ssWages,
    medicareWages: ytd.medicareWages,
    additionalMedicareWages: ytd.additionalMedicareWages,
    futaWages: ytd.futaWages,
    sutaWages: ytd.sutaWages,
    laWages: ytd.laWages,
    traditional401k: ytd.traditional401k,
  };
}

function validateScenario(
  input: PayrollLineInput,
  normalized: {
    readonly payType: PayType;
    readonly workState: string;
    readonly filingStatus: FilingStatus;
    readonly laFilingStatus: FilingStatus;
  },
  period: number,
  otHours: Rat,
): void {
  const currency = String(
    readLineField(input, "currency") ?? readLineField(input, "currencyCode", "currency_code") ?? "USD",
  ).toUpperCase();
  if (currency !== "USD") {
    unsupported(`non-USD payroll currency "${currency}" is out of preview scope`, { currency });
  }
  if (normalized.workState.toUpperCase() !== "LA") {
    unsupported(`work_state "${normalized.workState}" is out of Louisiana preview scope`, {
      workState: normalized.workState,
    });
  }
  if (
    readLineField(input, "localWageTax", "local_wage_tax") === true ||
    readLineField(input, "municipalWageTax", "municipal_wage_tax") === true ||
    readLineField(input, "localIncomeTax", "local_income_tax") === true
  ) {
    unsupported("local/municipal wage tax is out of preview scope");
  }
  if (
    readLineField(input, "nra") === true ||
    readLineField(input, "nonResidentAlien", "non_resident_alien") === true ||
    normalized.filingStatus === ("nonresident_alien" as FilingStatus)
  ) {
    unsupported("non-resident alien W-4 rules are out of preview scope");
  }
  if (readLineField(input, "statutoryEmployee", "statutory_employee") === true) {
    unsupported("statutory employee rules are out of preview scope");
  }
  const workStates = readLineField(input, "workStates", "work_states");
  const reciprocityState = readLineField(input, "reciprocityState", "reciprocity_state");
  if (
    readLineField(input, "multiState", "multi_state") === true ||
    readLineField(input, "multiStateReciprocity", "multi_state_reciprocity") === true ||
    (Array.isArray(workStates) && workStates.length > 1) ||
    (reciprocityState !== undefined &&
      String(reciprocityState).toUpperCase() !== "LA" &&
      String(reciprocityState).trim() !== "")
  ) {
    unsupported("multi-state reciprocity is out of preview scope");
  }
  if (
    readLineField(input, "amendedPayroll", "amended_payroll") === true ||
    readLineField(input, "priorPeriodAmendment", "prior_period_amendment") === true ||
    readLineField(input, "filing941X", "filing_941x") === true
  ) {
    unsupported("prior-period amended payroll (941-X) is out of preview scope");
  }
  const garnishmentType = readLineField(input, "garnishmentType", "garnishment_type");
  if (
    readLineField(input, "childSupport", "child_support") === true ||
    readLineField(input, "irsLevy", "irs_levy") === true ||
    readLineField(input, "taxLevy", "tax_levy") === true ||
    (garnishmentType !== undefined && /child|support|irs|levy/i.test(String(garnishmentType)))
  ) {
    unsupported("child-support / IRS-levy multi-tier garnishment caps are out of preview scope");
  }
  if (
    normalized.payType === "tipped" &&
    compare(otHours, ZERO) > 0 &&
    (readLineField(input, "multiRateBlended", "multi_rate_blended") === true ||
      readLineField(input, "blendedRegularRate", "blended_regular_rate") !== undefined ||
      readLineField(input, "overtimeRateMode", "overtime_rate_mode") === "blended" ||
      readLineField(input, "overtimeRates", "overtime_rates") !== undefined)
  ) {
    unsupported("multi-rate blended regular-rate tipped overtime is out of preview scope");
  }
  void period;
}

function deductionTier(category: DeductionCategory): number {
  switch (category) {
    case "sec125_health":
    case "hsa":
      return 10;
    case "401k_trad":
      return 20;
    case "401k_roth":
    case "other":
      return 40;
    case "garnishment":
      return 50;
    default:
      return 40;
  }
}

function planAnnualLimit(
  plan: DeductionPlanDefinition,
  category: DeductionCategory,
  tables: TaxYearTables,
): Rat | null {
  const annualLimit = readField(plan, "annualLimit", "annual_limit");
  if (annualLimit !== undefined && annualLimit !== null) {
    return parseNonNegativeRat(annualLimit, "annualLimit");
  }
  const annualLimitNum = readField(plan, "annualLimitNum", "annual_limit_num");
  if (annualLimitNum !== undefined && annualLimitNum !== null) {
    const num = parseNonNegativeRat(annualLimitNum, "annualLimitNum");
    const denomRaw = readField(plan, "annualLimitDenom", "annual_limit_denom");
    const denom =
      denomRaw === undefined || denomRaw === null
        ? ONE
        : parsePositiveRat(denomRaw, "annualLimitDenom");
    return div(num, denom, "annualLimit");
  }
  if (category === "401k_trad") {
    return parseNonNegativeRat(tables.flsa.default401kTradAnnualLimit, "401k default annual limit");
  }
  return null;
}

function normalizeDeductionInput(input: PayrollDeductionInput, tables: TaxYearTables): {
  readonly code: string;
  readonly name?: string;
  readonly category: DeductionCategory;
  readonly priorityOrder: number;
  readonly exemptFit: boolean;
  readonly exemptFica: boolean;
  readonly exemptLa: boolean;
  readonly employerMatchBps: number;
  readonly employerMatchCapBps: number;
  readonly annualLimit: Rat | null;
  readonly mode: "percent" | "fixed";
  readonly value: Rat;
  readonly ytdContribution: Rat;
  readonly original: PayrollDeductionInput;
  readonly index: number;
} | null {
  const inputRecord = asRecord(input);
  if (readField(inputRecord, "active") === false) return null;
  const plan = (asRecord(inputRecord.plan).category !== undefined ? inputRecord.plan : input) as DeductionPlanDefinition;
  const planRecord = asRecord(plan);
  const category = parseDeductionCategory(readField(planRecord, "category"));
  const modeValue = String(input.mode ?? "");
  if (modeValue !== "percent" && modeValue !== "fixed") {
    throw new AccountingError("E_CLI_ARGS", "deduction mode must be percent or fixed");
  }
  const value = parseNonNegativeRat(readField(inputRecord, "value"), "deduction value");
  const priorityRaw = readField(planRecord, "priorityOrder", "priority_order");
  const priorityOrder =
    priorityRaw !== undefined && Number.isFinite(Number(priorityRaw)) ? Number(priorityRaw) : 10;
  const matchRaw = readField(planRecord, "employerMatchBps", "employer_match_bps");
  const employerMatchBps =
    matchRaw !== undefined && Number.isFinite(Number(matchRaw)) ? Number(matchRaw) : 0;
  const matchCapRaw = readField(planRecord, "employerMatchCapBps", "employer_match_cap_bps");
  const employerMatchCapBps =
    matchCapRaw !== undefined && Number.isFinite(Number(matchCapRaw)) ? Number(matchCapRaw) : 0;
  if (employerMatchBps < 0 || employerMatchBps > 10000) {
    throw new AccountingError("E_CLI_ARGS", "employerMatchBps must be between 0 and 10000");
  }
  if (employerMatchCapBps < 0 || employerMatchCapBps > 10000) {
    throw new AccountingError("E_CLI_ARGS", "employerMatchCapBps must be between 0 and 10000");
  }
  const ytdContribution = parseNonNegativeRat(
    readField(inputRecord, "ytdContribution", "ytd_contribution") ??
      readField(inputRecord, "priorYtdContribution", "prior_ytd_contribution") ??
      0,
    "ytdContribution",
  );
  const planName = readField(planRecord, "name");
  const code = String(
    readField(planRecord, "code") ??
      readField(planRecord, "id") ??
      `deduction-${category}`,
  );
  return {
    code,
    ...(planName !== undefined ? { name: String(planName) } : {}),
    category,
    priorityOrder,
    exemptFit: readField(planRecord, "exemptFit", "exempt_fit") === true,
    exemptFica: readField(planRecord, "exemptFica", "exempt_fica") === true,
    exemptLa: readField(planRecord, "exemptLa", "exempt_la") === true,
    employerMatchBps,
    employerMatchCapBps,
    annualLimit: planAnnualLimit(plan, category, tables),
    mode: modeValue,
    value,
    ytdContribution,
    original: input,
    index: 0,
  };
}

function assertOrdinaryGarnishment(
  plan: DeductionPlanDefinition,
  code: string,
  name?: string,
  nestedPlan?: DeductionPlanDefinition,
): void {
  const planInfo = nestedPlan ?? plan;
  const garnType = readField(planInfo, "garnishmentType", "garnishment_type");
  const text = `${code} ${name ?? readField(planInfo, "name") ?? ""} ${garnType ?? ""}`.toLowerCase();
  if (
    readField(planInfo, "childSupport", "child_support") === true ||
    readField(planInfo, "irsLevy", "irs_levy") === true ||
    readField(planInfo, "multiTier", "multi_tier") === true ||
    /child[\s_-]*support|irs|levy|tax[\s_-]*levy/.test(text)
  ) {
    unsupported("child-support / IRS-levy multi-tier garnishment caps are out of preview scope", {
      code,
    });
  }
}

function planDesiredAmount(
  normalized: ReturnType<typeof normalizeDeductionInput> & object,
  grossWages: Rat,
  ytdBase?: Rat,
): Rat {
  let desired: Rat;
  if (normalized.mode === "fixed") {
    desired = normalized.value;
  } else {
    desired = mul(
      grossWages,
      div(normalized.value, parseRat("100", "percentDivisor"), "deduction percent"),
      "percent deduction",
    );
  }
  if (normalized.annualLimit !== null) {
    const ytd = ytdBase ?? normalized.ytdContribution;
    const remaining = zeroFloor(
      sub(normalized.annualLimit, ytd, "deduction annual remaining"),
    );
    desired = minRat(desired, remaining);
  }
  return roundHalfEvenCents(zeroFloor(desired));
}

function employerMatchFor(
  normalized: ReturnType<typeof normalizeDeductionInput> & object,
  grossWages: Rat,
  amount: Rat,
): Rat {
  if (normalized.employerMatchBps <= 0) return ZERO;
  let match = mul(
    amount,
    div(parseRat(String(normalized.employerMatchBps), "match bps"), parseRat("10000"), "match rate"),
    "employer match",
  );
  if (normalized.employerMatchCapBps > 0) {
    const cap = mul(
      grossWages,
      div(
        parseRat(String(normalized.employerMatchCapBps), "match cap bps"),
        parseRat("10000"),
        "match cap rate",
      ),
      "employer match cap",
    );
    match = minRat(match, cap);
  }
  return roundHalfEvenCents(zeroFloor(match));
}

function taxLine(
  taxCode: TaxCode,
  payer: "employee" | "employer",
  taxableWages: Rat,
  priorYtdWages: Rat,
  taxAmount: Rat,
): PayrollTaxLineResult {
  return { taxCode, payer, taxableWages, priorYtdWages, taxAmount };
}

function calculatePayrollLineInternal(
  input: PayrollLineInput,
  priorOverride?: NormalizedYtd,
): PayrollLineResult {
  const inputRecord = asRecord(input);
  const employee = input.employee ?? ({} as PayrollEmployeeInput);
  const payType = parsePayType(readLineField(input, "payType", "pay_type"));
  const rateInput = readLineField(input, "rate");
  if (rateInput === undefined || rateInput === null) {
    throw new AccountingError("E_CLI_ARGS", "employee rate is required");
  }
  const rate = parseNonNegativeRat(rateInput, "rate");
  const workState = String(readLineField(input, "workState", "work_state") ?? "LA");
  const rawFilingStatus = readLineField(input, "filingStatus", "filing_status") ?? "single";
  if (typeof rawFilingStatus === "string" && /nonresident|non-resident|\bnra\b/i.test(rawFilingStatus)) {
    unsupported("non-resident alien W-4 rules are out of preview scope");
  }
  const filingStatus = parseFilingStatus(rawFilingStatus, "filingStatus");
  const laFilingStatus = parseFilingStatus(
    readLineField(input, "laFilingStatus", "la_filing_status") ?? filingStatus,
    "laFilingStatus",
  );
  const w4Step2Higher = Boolean(readLineField(input, "w4Step2Higher", "w4_step2_higher") ?? false);
  const w4Step3Dependents =
    readLineField(input, "w4Step3Dependents", "w4_step3_dependents") ?? ZERO;
  const w4Step4aOtherIncome =
    readLineField(input, "w4Step4aOtherIncome", "w4_step4a_other_income") ?? ZERO;
  const w4Step4bDeductions =
    readLineField(input, "w4Step4bDeductions", "w4_step4b_deductions") ?? ZERO;
  const extraWithholding =
    readLineField(input, "extraWithholding", "extra_withholding") ?? ZERO;
  const frequencyRaw = readLineField(input, "frequency") as string | PayrollFrequency | undefined;
  const periodsRaw = readLineField(input, "periodsPerYear", "periods_per_year") as number | undefined;
  const period = assertPeriodsMatchFrequency({
    ...(frequencyRaw !== undefined ? { frequency: frequencyRaw } : {}),
    ...(periodsRaw !== undefined ? { periodsPerYear: periodsRaw } : {}),
  });

  const regularHours = parseNonNegativeRat(readLineField(input, "regularHours", "regular_hours") ?? 0, "regularHours");
  const otHours = parseNonNegativeRat(readLineField(input, "otHours", "ot_hours") ?? 0, "otHours");
  const dtHours = parseNonNegativeRat(readLineField(input, "dtHours", "dt_hours") ?? 0, "dtHours");
  const cashTips = parseNonNegativeRat(readLineField(input, "cashTips", "cash_tips") ?? 0, "cashTips");
  const chargedTips = parseNonNegativeRat(readLineField(input, "chargedTips", "charged_tips") ?? 0, "chargedTips");
  const bonus = parseNonNegativeRat(readLineField(input, "bonus") ?? 0, "bonus");
  const commission = parseNonNegativeRat(readLineField(input, "commission") ?? 0, "commission");
  const reimbursement = parseNonNegativeRat(readLineField(input, "reimbursement") ?? 0, "reimbursement");
  const tips = add(cashTips, chargedTips, "total tips");

  const taxScope = resolveTaxScopeValues(
    readLineField(input, "taxYear", "tax_year"),
    readLineField(input, "taxRuleVersion", "tax_rule_version"),
  );
  const tables = taxScope.tables;
  validateScenario(
    input,
    { payType, workState, filingStatus, laFilingStatus },
    period.periodsPerYear,
    otHours,
  );

  const periodsRat = parseRat(String(period.periodsPerYear), "periodsPerYear");
  const regularPayInput = readLineField(input, "regularPay", "regular_pay");
  const regularPay =
    regularPayInput !== undefined
      ? roundHalfEvenCents(parseNonNegativeRat(regularPayInput, "regularPay"))
      : payType === "salary" && readLineField(input, "regularHours", "regular_hours") === undefined
        ? roundHalfEvenCents(rate)
        : roundHalfEvenCents(mul(regularHours, rate, "regular pay"));
  const federalMinimumWage = parseRat(tables.flsa.federalMinimumWage);
  const regularBaseRate = maxRat(rate, federalMinimumWage);
  const tipCredit = minRat(
    zeroFloor(sub(federalMinimumWage, rate, "tip credit")),
    parseRat(tables.flsa.fullTipCredit, "full tip credit"),
  );
  let overtimePay: Rat;
  let doubleTimePay: Rat;
  let tippedOvertimeRate = ZERO;
  let tippedDoubleTimeRate = ZERO;
  if (payType === "tipped") {
    const otFloor = ceilCents(
      zeroFloor(
        sub(
          mul(
            regularBaseRate,
            parseRat(tables.flsa.overtimeMultiplier),
            "FLSA OT floor",
          ),
          tipCredit,
          "tipped OT floor",
        ),
      ),
    );
    tippedOvertimeRate = otFloor;
    overtimePay = roundHalfEvenCents(mul(otHours, otFloor, "tipped overtime pay"));
    const dtFloor = ceilCents(
      zeroFloor(
        sub(
          mul(
            regularBaseRate,
            parseRat(tables.flsa.doubleTimeMultiplier),
            "FLSA DT floor",
          ),
          tipCredit,
          "tipped DT floor",
        ),
      ),
    );
    tippedDoubleTimeRate = dtFloor;
    doubleTimePay = roundHalfEvenCents(mul(dtHours, dtFloor, "tipped double time pay"));
  } else {
    overtimePay = roundHalfEvenCents(
      mul(
        otHours,
        mul(rate, parseRat(tables.flsa.overtimeMultiplier), "overtime rate"),
        "overtime pay",
      ),
    );
    doubleTimePay = roundHalfEvenCents(
      mul(
        dtHours,
        mul(rate, parseRat(tables.flsa.doubleTimeMultiplier), "double time rate"),
        "double time pay",
      ),
    );
  }
  const tipMakeup =
    payType === "tipped"
      ? roundHalfEvenCents(
          zeroFloor(
            sub(
              mul(regularHours, parseRat(tables.flsa.federalMinimumWage), "FLSA minimum wage floor"),
              add(mul(regularHours, rate, "regular cash wage"), tips, "cash wage plus tips"),
              "tip make-up",
            ),
          ),
        )
      : ZERO;
  const ficaTipCredit =
    payType === "tipped" && compare(tips, ZERO) > 0
      ? roundHalfEvenCents(
          zeroFloor(
            mul(
              zeroFloor(
                sub(
                  tips,
                  zeroFloor(
                    sub(
                      mul(
                        regularHours,
                        parseRat(tables.flsa.irc45bBaselineTipRate),
                        "IRC 45B baseline",
                      ),
                      mul(regularHours, rate, "regular cash wage"),
                      "IRC 45B threshold",
                    ),
                  ),
                  "IRC 45B excess tips",
                ),
              ),
              parseRat(tables.flsa.irc45bFicaRate),
              "IRC 45B FICA tip credit",
            ),
          ),
        )
      : ZERO;
  const gross = add(
    add(
      add(
        add(regularPay, overtimePay, "regular plus OT"),
        add(doubleTimePay, tips, "DT plus tips"),
        "earnings",
      ),
      add(tipMakeup, bonus, "makeup plus bonus"),
      "earnings plus tip makeup",
    ),
    commission,
    "gross wages",
  );

  const deductionInputs = (readLineField(input, "deductions") as readonly PayrollDeductionInput[] | undefined) ?? employee.deductions ?? [];
  const normalizedDeductions = deductionInputs
    .map((deduction, index) => {
      const normalized = normalizeDeductionInput(deduction, tables);
      return normalized ? { ...normalized, index } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => {
      const tierDiff = deductionTier(a.category) - deductionTier(b.category);
      if (tierDiff !== 0) return tierDiff;
      if (a.priorityOrder !== b.priorityOrder) return a.priorityOrder - b.priorityOrder;
      const codeDiff = a.code.localeCompare(b.code);
      if (codeDiff !== 0) return codeDiff;
      return a.index - b.index;
    });

  const priorNorm =
    priorOverride ??
    normalizeYtd(
      (readLineField(input, "priorYtd", "prior_ytd") ?? readLineField(input, "ytd")) as YtdContext | undefined,
    );
  const preTaxPlans = normalizedDeductions.filter(
    (entry) => deductionTier(entry.category) <= 20,
  );
  const postTaxPlans = normalizedDeductions.filter(
    (entry) => deductionTier(entry.category) === 40,
  );
  const garnishmentPlans = normalizedDeductions.filter(
    (entry) => deductionTier(entry.category) === 50,
  );

  let fitReduction = ZERO;
  let ficaReduction = ZERO;
  let laReduction = ZERO;
  const processed: Array<{
    readonly normalized: (typeof normalizedDeductions)[number];
    amount: Rat;
    employerMatch: Rat;
    tier: number;
  }> = [];
  let samePaycheckTrad401k = ZERO;
  for (const entry of preTaxPlans) {
    let ytdBase: Rat | undefined;
    if (entry.category === "401k_trad") {
      const prior401k = maxRat(entry.ytdContribution, priorNorm.traditional401k);
      ytdBase = add(prior401k, samePaycheckTrad401k, "401k YTD plus current paycheck");
    }
    const amount = planDesiredAmount(entry, gross, ytdBase);
    if (entry.category === "401k_trad") {
      samePaycheckTrad401k = add(samePaycheckTrad401k, amount, "current paycheck 401k");
    }
    const match = employerMatchFor(entry, gross, amount);
    processed.push({ normalized: entry, amount, employerMatch: match, tier: deductionTier(entry.category) });
    if (entry.exemptFit) fitReduction = add(fitReduction, amount, "FIT pretax reduction");
    if (entry.exemptFica) ficaReduction = add(ficaReduction, amount, "FICA pretax reduction");
    if (entry.exemptLa) laReduction = add(laReduction, amount, "LA pretax reduction");
  }
  const pretaxDed = processed.reduce((sum, entry) => add(sum, entry.amount, "pretax total"), ZERO);

  const taxableFit = zeroFloor(sub(gross, fitReduction, "FIT taxable wages"));
  const taxableFica = zeroFloor(sub(gross, ficaReduction, "FICA taxable wages"));
  const taxableLa = zeroFloor(sub(gross, laReduction, "LA taxable wages"));

  const fit = calculateFederalIncomeTax({
    wagesPerPeriod: taxableFit,
    periodsPerYear: period.periodsPerYear,
    filingStatus,
    step2Higher: w4Step2Higher,
    step3Dependents: w4Step3Dependents,
    step4aOtherIncome: w4Step4aOtherIncome,
    step4bDeductions: w4Step4bDeductions,
    extraWithholding,
    taxYear: taxScope.taxYear,
  });
  const la = calculateLouisianaWithholding({
    wagesPerPeriod: taxableLa,
    periodsPerYear: period.periodsPerYear,
    filingStatus: laFilingStatus,
    taxYear: taxScope.taxYear,
  });

  const ssCap = parseNonNegativeRat(tables.fica.socialSecurityWageCap, "SS wage cap");
  const ssRemaining = zeroFloor(sub(ssCap, priorNorm.ssWages, "SS remaining cap"));
  const ssTaxable = minRat(taxableFica, ssRemaining);
  const ssRate = parseRat(tables.fica.socialSecurityRate, "SS rate");
  const ssTax = roundHalfEvenCents(mul(ssTaxable, ssRate, "SS tax"));
  const medicareRate = parseRat(tables.fica.medicareRate, "Medicare rate");
  const medicareTax = roundHalfEvenCents(mul(taxableFica, medicareRate, "Medicare tax"));
  const addlMedicareThreshold = parseNonNegativeRat(
    tables.fica.additionalMedicareThreshold,
    "Additional Medicare threshold",
  );
  const addlMedicareTaxable = zeroFloor(
    minRat(
      taxableFica,
      sub(
        add(priorNorm.additionalMedicareWages, taxableFica, "Medicare wages YTD"),
        addlMedicareThreshold,
        "Additional Medicare excess",
      ),
    ),
  );
  const addlMedicareTax = roundHalfEvenCents(
    mul(
      addlMedicareTaxable,
      parseRat(tables.fica.additionalMedicareRate, "Additional Medicare rate"),
      "Additional Medicare tax",
    ),
  );
  const futaCap = parseNonNegativeRat(tables.futa.wageCap, "FUTA wage cap");
  const futaRemaining = zeroFloor(sub(futaCap, priorNorm.futaWages, "FUTA remaining cap"));
  const futaTaxable = minRat(taxableFica, futaRemaining);
  const futaTax = roundHalfEvenCents(
    mul(futaTaxable, parseRat(tables.futa.netEmployerRate), "FUTA tax"),
  );
  const sutaRaw = readLineField(input, "sutaRateBps", "suta_rate_bps");
  const sutaRateBps =
    sutaRaw !== undefined && sutaRaw !== null ? Number(sutaRaw) : tables.suta.defaultRateBps;
  if (!Number.isFinite(sutaRateBps) || sutaRateBps < 0 || sutaRateBps > 10000) {
    throw new AccountingError("E_CLI_ARGS", "sutaRateBps must be between 0 and 10000");
  }
  const sutaCap = parseNonNegativeRat(tables.suta.wageCap, "SUTA wage cap");
  const sutaRemaining = zeroFloor(sub(sutaCap, priorNorm.sutaWages, "SUTA remaining cap"));
  const sutaTaxable = minRat(taxableFica, sutaRemaining);
  const sutaTax = roundHalfEvenCents(
    mul(
      sutaTaxable,
      div(parseRat(String(sutaRateBps)), parseRat("10000"), "SUTA rate"),
      "SUTA tax",
    ),
  );

  const taxLines: PayrollTaxLineResult[] = [
    taxLine("FED_FIT", "employee", taxableFit, priorNorm.fitWages, fit.withholding),
    taxLine("FED_SS_EE", "employee", ssTaxable, priorNorm.ssWages, ssTax),
    taxLine("FED_SS_ER", "employer", ssTaxable, priorNorm.ssWages, ssTax),
    taxLine("FED_MED_EE", "employee", taxableFica, priorNorm.medicareWages, medicareTax),
    taxLine(
      "FED_MED_ADDL",
      "employee",
      addlMedicareTaxable,
      priorNorm.additionalMedicareWages,
      addlMedicareTax,
    ),
    taxLine("FED_MED_ER", "employer", taxableFica, priorNorm.medicareWages, medicareTax),
    taxLine("FED_FUTA", "employer", futaTaxable, priorNorm.futaWages, futaTax),
    taxLine("LA_SIT", "employee", taxableLa, priorNorm.laWages, la.withholding),
    taxLine("LA_SUTA", "employer", sutaTaxable, priorNorm.sutaWages, sutaTax),
  ];
  const eeTax = taxLines
    .filter((line) => line.payer === "employee")
    .reduce((sum, line) => add(sum, line.taxAmount, "employee taxes"), ZERO);
  const erTax = taxLines
    .filter((line) => line.payer === "employer")
    .reduce((sum, line) => add(sum, line.taxAmount, "employer taxes"), ZERO);

  for (const entry of postTaxPlans) {
    const amount = planDesiredAmount(entry, gross);
    const match = employerMatchFor(entry, gross, amount);
    processed.push({ normalized: entry, amount, employerMatch: match, tier: deductionTier(entry.category) });
  }
  if (garnishmentPlans.length > 0) {
    const weeksInPeriod = div(
      parseRat("52"),
      periodsRat,
      "weeks in period",
    );
    const disposable = zeroFloor(sub(gross, eeTax, "CCPA disposable earnings"));
    const twentyFivePercent = mul(
      disposable,
      parseRat("0.25"),
      "CCPA 25 percent cap",
    );
    const protectedAmount = mul(
      mul(parseRat("30"), parseRat(tables.flsa.federalMinimumWage), "CCPA protected weekly amount"),
      weeksInPeriod,
      "CCPA protected period amount",
    );
    const remainderCap = zeroFloor(sub(disposable, protectedAmount, "CCPA remainder cap"));
    const ccpaCap = roundHalfEvenCents(minRat(twentyFivePercent, remainderCap));
    let garnishAssigned = ZERO;
    for (const entry of garnishmentPlans) {
      assertOrdinaryGarnishment(entry.original, entry.code, entry.name, entry.original.plan);
      const desired = planDesiredAmount(entry, gross);
      const available = zeroFloor(sub(ccpaCap, garnishAssigned, "garnishment remaining cap"));
      const amount = minRat(desired, available);
      garnishAssigned = add(garnishAssigned, amount, "garnishment assigned");
      const match = employerMatchFor(entry, gross, amount);
      processed.push({
        normalized: entry,
        amount,
        employerMatch: match,
        tier: deductionTier(entry.category),
      });
    }
  }

  const deductionResults: PayrollDeductionResult[] = processed.map((entry, index) => ({
    sequence: index + 1,
    tier: entry.tier,
    code: entry.normalized.code,
    ...(entry.normalized.name !== undefined ? { name: entry.normalized.name } : {}),
    category: entry.normalized.category,
    mode: entry.normalized.mode,
    amount: entry.amount,
    exemptFit: entry.normalized.exemptFit,
    exemptFica: entry.normalized.exemptFica,
    exemptLa: entry.normalized.exemptLa,
    employerMatch: entry.employerMatch,
    ...(entry.normalized.annualLimit !== null
      ? { annualLimit: entry.normalized.annualLimit }
      : {}),
  }));
  const posttaxDed = deductionResults
    .filter((entry) => entry.tier >= 40)
    .reduce((sum, entry) => add(sum, entry.amount, "post-tax deductions"), ZERO);
  const erBenefit = deductionResults.reduce(
    (sum, entry) => add(sum, entry.employerMatch, "employer benefits"),
    ZERO,
  );
  const totalDeductions = add(pretaxDed, posttaxDed, "total deductions");
  const net = sub(
    add(gross, reimbursement, "gross plus reimbursement"),
    add(totalDeductions, eeTax, "deductions plus taxes"),
    "net pay",
  );
  if (net.num < 0n) {
    throw new AccountingError(
      "E_PAYROLL_NEGATIVE_NET",
      `calculated net pay is negative (${wireRat(net).num}/${wireRat(net).denom})`,
      {
        gross: wireRat(gross),
        deductions: wireRat(totalDeductions),
        employeeTaxes: wireRat(eeTax),
        reimbursement: wireRat(reimbursement),
        net: wireRat(net),
      },
    );
  }

  const orderEntries: string[] = [];
  for (const entry of deductionResults) {
    if (entry.tier === 40 && !orderEntries.includes("employee_taxes")) {
      orderEntries.push("employee_taxes");
    }
    orderEntries.push(`${entry.category}:${entry.code}`);
  }
  if (!orderEntries.includes("employee_taxes")) {
    const postIndex = orderEntries.findIndex((item) => item.startsWith("401k_roth:") || item.startsWith("other:") || item.startsWith("garnishment:"));
    if (postIndex >= 0) orderEntries.splice(postIndex, 0, "employee_taxes");
    else orderEntries.push("employee_taxes");
  }

  return {
    taxRuleVersion: taxScope.taxRuleVersion,
    taxYear: taxScope.taxYear,
    periodsPerYear: period.periodsPerYear,
    ...(period.frequency ? { frequency: period.frequency } : {}),
    ...(readField(input.employee, "id") !== undefined
      ? { employeeId: String(readField(input.employee, "id")) }
      : {}),
    regularHours,
    otHours,
    dtHours,
    cashTips,
    chargedTips,
    regularPay,
    overtimePay,
    doubleTimePay,
    tips,
    tipMakeup,
    ficaTipCredit,
    ficaTipCreditNote:
      "Informational IRC §45B employer FICA tip credit estimate only; subject to Form 8846 eligibility and limitations.",
    tippedOvertimeRate,
    tippedDoubleTimeRate,
    bonus,
    commission,
    reimbursement,
    gross,
    pretaxDed,
    posttaxDed,
    totalDeductions,
    eeTax,
    erTax,
    erBenefit,
    net,
    taxableFit,
    taxableLa,
    taxableFica,
    ytdGross: add(priorNorm.gross, gross, "ytd gross"),
    deductions: deductionResults,
    taxLines,
    withholdingOrder: orderEntries,
  };
}

export function calculateFederalIncomeTaxAnnual(input: {
  readonly taxableIncome: unknown;
  readonly filingStatus?: FilingStatus | string;
  readonly taxYear?: number;
}): Rat {
  const tables = getTaxTablesForYear(Number(input.taxYear ?? TAX_YEAR));
  const filingStatus = parseFilingStatus(input.filingStatus ?? "single", "filingStatus");
  const taxableIncome = parseNonNegativeRat(input.taxableIncome, "taxableIncome");
  const scheduleStatus = filingStatus === "none" ? "single" : filingStatus;
  const rows = tables.federalIncomeTaxBrackets[scheduleStatus];
  const bracket = selectPercentageRow(rows, taxableIncome, false, scheduleStatus);
  const tax = add(
    parseRat(bracket.base, "bracket base"),
    mul(
      parseRat(bracket.rate, "bracket rate"),
      sub(taxableIncome, parseRat(bracket.exceeds, "bracket exceeds"), "bracket excess"),
      "bracket tax",
    ),
    "annual federal income tax",
  );
  return roundHalfEvenCents(tax);
}

function ratFromCents(cents: bigint): Rat {
  if (cents === 0n) return ZERO;
  return mul(
    parseNonNegativeRat(cents.toString(), "installment cents"),
    parseNonNegativeRat("0.01", "cent"),
    "installment amount",
  );
}

export function calculatePayrollLine(input: PayrollLineInput): PayrollLineResult {
  return calculatePayrollLineInternal(input);
}

export const calcPayrollLine = calculatePayrollLine;
export const computePayrollLine = calculatePayrollLine;
export const calculatePayLine = calculatePayrollLine;

export interface PayrollRunInput {
  readonly lines: readonly PayrollLineInput[];
  readonly frequency?: PayrollFrequency | string;
  readonly periodsPerYear?: number;
  readonly sutaRateBps?: number;
  readonly taxRuleVersion?: string;
  readonly taxYear?: number;
  readonly currency?: string;
  readonly currencyCode?: string;
}

export interface PayrollRunResult {
  readonly taxRuleVersion: string;
  readonly taxYear: number;
  readonly frequency?: PayrollFrequency;
  readonly periodsPerYear: number;
  readonly sutaRateBps: number;
  readonly employeeCount: number;
  readonly lines: readonly PayrollLineResult[];
  readonly taxLines: readonly (PayrollTaxLineResult & { readonly lineIndex: number })[];
  readonly totals: {
    readonly gross: Rat;
    readonly tips: Rat;
    readonly tipMakeup: Rat;
    readonly ficaTipCredit: Rat;
    readonly pretaxDed: Rat;
    readonly posttaxDed: Rat;
    readonly deductions: Rat;
    readonly eeTax: Rat;
    readonly erTax: Rat;
    readonly erBenefits: Rat;
    readonly reimbursements: Rat;
    readonly net: Rat;
  };
  readonly taxParamsSnapshot: TaxParamsSnapshot;
}

export function calculatePayrollRun(input: PayrollRunInput): PayrollRunResult {
  if (!Array.isArray(input.lines)) {
    throw new AccountingError("E_CLI_ARGS", "payroll run lines must be an array");
  }
  const inputRecord = asRecord(input);
  const runFrequency = readField(inputRecord, "frequency") as string | PayrollFrequency | undefined;
  const runPeriods = readField(inputRecord, "periodsPerYear", "periods_per_year") as number | undefined;
  const period = assertPeriodsMatchFrequency({
    ...(runFrequency !== undefined ? { frequency: runFrequency } : {}),
    ...(runPeriods !== undefined ? { periodsPerYear: runPeriods } : {}),
  });
  const runTaxScope = resolveTaxScopeValues(
    readField(inputRecord, "taxYear", "tax_year"),
    readField(inputRecord, "taxRuleVersion", "tax_rule_version"),
  );
  const sutaRateBps =
    (readField(inputRecord, "sutaRateBps", "suta_rate_bps") as number | undefined) ??
    runTaxScope.tables.suta.defaultRateBps;
  const lineResults: PayrollLineResult[] = [];
  const allTaxLines: Array<PayrollTaxLineResult & { lineIndex: number }> = [];
  const accumulated = new Map<string, NormalizedYtd>();
  for (let index = 0; index < input.lines.length; index += 1) {
    const rawLine = input.lines[index]!;
    const rawLineRecord = asRecord(rawLine);
    const rawEmployerRecord = asRecord(rawLine.employee);
    const rawLineTaxYear = readLineField(rawLine, "taxYear", "tax_year");
    if (rawLineTaxYear !== undefined && Number(rawLineTaxYear) !== runTaxScope.taxYear) {
      unsupported("line taxYear must match payroll run taxYear", {
        lineTaxYear: rawLineTaxYear,
        runTaxYear: runTaxScope.taxYear,
      });
    }
    const rawLineRule = readLineField(rawLine, "taxRuleVersion", "tax_rule_version");
    if (rawLineRule !== undefined && String(rawLineRule) !== runTaxScope.taxRuleVersion) {
      unsupported("line taxRuleVersion must match payroll run taxRuleVersion", {
        lineTaxRuleVersion: rawLineRule,
        runTaxRuleVersion: runTaxScope.taxRuleVersion,
      });
    }
    const employeeKey = String(
      readField(rawEmployerRecord, "id") ??
        readField(rawEmployerRecord, "empNo", "emp_no") ??
        readField(rawLineRecord, "employeeId", "employee_id") ??
        `line-${index}`,
    );
    const explicitPrior = normalizeYtd(
      (readLineField(rawLine, "priorYtd", "prior_ytd") ?? readLineField(rawLine, "ytd")) as YtdContext | undefined,
    );
    const previous = accumulated.get(employeeKey);
    const prior = previous ? addYtd(previous, explicitPrior) : explicitPrior;
    const mergedLine: PayrollLineInput = {
      ...rawLine,
      ...(readLineField(rawLine, "frequency") === undefined && runFrequency !== undefined
        ? { frequency: runFrequency }
        : {}),
      ...(readLineField(rawLine, "periodsPerYear", "periods_per_year") === undefined &&
      readLineField(rawLine, "frequency") === undefined
        ? { periodsPerYear: period.periodsPerYear }
        : {}),
      ...(readLineField(rawLine, "sutaRateBps", "suta_rate_bps") === undefined
        ? { sutaRateBps }
        : {}),
      taxRuleVersion: runTaxScope.taxRuleVersion,
      taxYear: runTaxScope.taxYear,
      ...(readLineField(rawLine, "currency") === undefined &&
      readField(inputRecord, "currency") !== undefined
        ? { currency: String(readField(inputRecord, "currency")) }
        : {}),
      ...(readLineField(rawLine, "currencyCode", "currency_code") === undefined &&
      readField(inputRecord, "currencyCode", "currency_code") !== undefined
        ? { currencyCode: String(readField(inputRecord, "currencyCode", "currency_code")) }
        : {}),
    };
    const result = calculatePayrollLineInternal(
      { ...mergedLine, priorYtd: ytdToContext(prior) },
      prior,
    );
    lineResults.push(result);
    for (const line of result.taxLines) {
      allTaxLines.push({ ...line, lineIndex: index });
    }
    const trad401k = result.deductions
      .filter((entry) => entry.category === "401k_trad")
      .reduce((sum, entry) => add(sum, entry.amount, "401k trad contribution"), ZERO);
    const taxByCode = new Map(result.taxLines.map((line) => [line.taxCode, line]));
    const lineYtd: NormalizedYtd = {
      gross: result.gross,
      fitWages: result.taxableFit,
      ssWages: taxByCode.get("FED_SS_EE")?.taxableWages ?? ZERO,
      medicareWages: result.taxableFica,
      additionalMedicareWages: result.taxableFica,
      futaWages: taxByCode.get("FED_FUTA")?.taxableWages ?? ZERO,
      sutaWages: taxByCode.get("LA_SUTA")?.taxableWages ?? ZERO,
      laWages: result.taxableLa,
      traditional401k: trad401k,
    };
    accumulated.set(employeeKey, addYtd(prior, lineYtd));
  }
  const sumLines = (selector: (line: PayrollLineResult) => Rat): Rat =>
    lineResults.reduce((sum, line) => add(sum, selector(line), "run total"), ZERO);
  const totals = {
    gross: sumLines((line) => line.gross),
    tips: sumLines((line) => line.tips),
    tipMakeup: sumLines((line) => line.tipMakeup),
    ficaTipCredit: sumLines((line) => line.ficaTipCredit),
    pretaxDed: sumLines((line) => line.pretaxDed),
    posttaxDed: sumLines((line) => line.posttaxDed),
    deductions: sumLines((line) => line.totalDeductions),
    eeTax: sumLines((line) => line.eeTax),
    erTax: sumLines((line) => line.erTax),
    erBenefits: sumLines((line) => line.erBenefit),
    reimbursements: sumLines((line) => line.reimbursement),
    net: sumLines((line) => line.net),
  };
  return {
    taxRuleVersion: runTaxScope.taxRuleVersion,
    taxYear: runTaxScope.taxYear,
    ...(period.frequency ? { frequency: period.frequency } : {}),
    periodsPerYear: period.periodsPerYear,
    sutaRateBps,
    employeeCount: lineResults.length,
    lines: lineResults,
    taxLines: allTaxLines,
    totals,
    taxParamsSnapshot: createTaxParamsSnapshot({ taxYear: runTaxScope.taxYear }),
  };
}

export const calcPayrollRun = calculatePayrollRun;
export const computePayrollRun = calculatePayrollRun;

export interface SelfEmployedTaxInput {
  readonly netSelfEmploymentIncome?: unknown;
  readonly netIncome?: unknown;
  readonly selfEmploymentIncome?: unknown;
  readonly filingStatus?: FilingStatus | string;
  readonly workState?: string;
  readonly currency?: string;
  readonly currencyCode?: string;
  readonly taxRuleVersion?: string;
  readonly taxYear?: number;
}

export interface SelfEmployedQuarterlyInstallment {
  readonly quarter: "Q1" | "Q2" | "Q3" | "Q4";
  readonly dueDate: string;
  readonly dueDateLabel: string;
  readonly amount: Rat;
}

export interface SelfEmployedTaxResult {
  readonly taxRuleVersion: string;
  readonly taxYear: number;
  readonly filingStatus: FilingStatus;
  readonly rate: Rat;
  readonly standardDeduction: Rat;
  readonly netSelfEmploymentIncome: Rat;
  readonly taxableIncome: Rat;
  /** Louisiana 3.00% flat estimator; retained for backwards compatibility. */
  readonly estimatedTax: Rat;
  readonly louisianaIncomeTax: Rat;
  readonly seBase: Rat;
  readonly ssTax: Rat;
  readonly medicareTax: Rat;
  readonly additionalMedicareTax: Rat;
  readonly seTaxTotal: Rat;
  readonly halfSeDeduction: Rat;
  readonly federalAgi: Rat;
  readonly federalStandardDeduction: Rat;
  readonly federalTaxableIncome: Rat;
  readonly federalIncomeTax: Rat;
  readonly totalEstimatedTax: Rat;
  readonly quarterlyInstallments: readonly SelfEmployedQuarterlyInstallment[];
  readonly louisianaProvisional?: boolean;
  readonly louisianaProvisionalReason?: string;
  readonly disclaimer: "ESTIMATE ONLY — CONSULT CPA";
}

export function calculateSelfEmployedTax(input: SelfEmployedTaxInput): SelfEmployedTaxResult {
  const record = asRecord(input);
  const filingStatus = parseFilingStatus(readField(record, "filingStatus", "filing_status") ?? "single", "filingStatus");
  const workState = String(readField(record, "workState", "work_state") ?? "LA");
  const currency = String(
    readField(record, "currency") ?? readField(record, "currencyCode", "currency_code") ?? "USD",
  ).toUpperCase();
  const taxScope = resolveTaxScopeValues(
    readField(record, "taxYear", "tax_year"),
    readField(record, "taxRuleVersion", "tax_rule_version"),
  );
  const taxYear = taxScope.taxYear;
  const tables = taxScope.tables;
  const taxRuleVersion = taxScope.taxRuleVersion;
  if (workState.toUpperCase() !== "LA") unsupported(`work_state "${workState}" is out of Louisiana preview scope`);
  if (currency !== "USD") unsupported(`non-USD payroll currency "${currency}" is out of preview scope`);
  const incomeInput =
    readField(record, "netSelfEmploymentIncome", "net_self_employment_income") ??
    readField(record, "netIncome", "net_income") ??
    readField(record, "selfEmploymentIncome", "self_employment_income");
  if (incomeInput === undefined || incomeInput === null) {
    throw new AccountingError("E_CLI_ARGS", "netSelfEmploymentIncome is required");
  }
  const netSelfEmploymentIncome = parseNonNegativeRat(
    incomeInput,
    "netSelfEmploymentIncome",
  );
  const standardDeduction = parseNonNegativeRat(
    tables.louisiana.standardDeductions[filingStatus],
    "LA standard deduction",
  );
  const taxableIncome = zeroFloor(
    sub(netSelfEmploymentIncome, standardDeduction, "SE taxable income"),
  );
  const rate = parseRat(tables.louisiana.individualIncomeTaxRate, "LA individual rate");
  const louisianaIncomeTax = roundHalfEvenCents(mul(taxableIncome, rate, "Solo SE LA tax"));

  const seBase = mul(
    netSelfEmploymentIncome,
    parseNonNegativeRat("0.9235", "SE earnings factor"),
    "SE base",
  );
  const ssCap = parseNonNegativeRat(tables.fica.socialSecurityWageCap, "SS wage cap");
  const ssTax = roundHalfEvenCents(
    mul(
      minRat(seBase, ssCap),
      mul(parseRat(tables.fica.socialSecurityRate), parseRat("2"), "SE social security rate"),
      "SE social security tax",
    ),
  );
  const medicareTax = roundHalfEvenCents(
    mul(
      seBase,
      mul(parseRat(tables.fica.medicareRate), parseRat("2"), "SE Medicare combined rate"),
      "SE Medicare tax",
    ),
  );
  const additionalMedicareThreshold =
    filingStatus === "married_joint"
      ? parseNonNegativeRat("250000", "Additional Medicare MFJ threshold")
      : parseNonNegativeRat("200000", "Additional Medicare threshold");
  const additionalMedicareTax = roundHalfEvenCents(
    mul(
      zeroFloor(sub(seBase, additionalMedicareThreshold, "SE additional Medicare excess")),
      parseRat(tables.fica.additionalMedicareRate, "Additional Medicare rate"),
      "SE additional Medicare tax",
    ),
  );
  const seTaxTotal = add(
    add(ssTax, medicareTax, "SE payroll taxes"),
    additionalMedicareTax,
    "SE tax total",
  );
  const halfSeDeduction = roundHalfEvenCents(
    mul(
      add(ssTax, medicareTax, "SE tax excluding additional Medicare"),
      parseRat("0.5"),
      "half SE deduction",
    ),
  );
  const federalAgi = zeroFloor(
    sub(netSelfEmploymentIncome, halfSeDeduction, "federal AGI"),
  );
  const federalStandardDeduction = parseNonNegativeRat(
    tables.federalStandardDeduction[filingStatus],
    "federal standard deduction",
  );
  const federalTaxableIncome = zeroFloor(
    sub(federalAgi, federalStandardDeduction, "federal taxable income"),
  );
  const federalIncomeTax = calculateFederalIncomeTaxAnnual({
    taxableIncome: federalTaxableIncome,
    filingStatus,
    taxYear,
  });
  const totalEstimatedTax = add(
    add(seTaxTotal, federalIncomeTax, "SE plus federal tax"),
    louisianaIncomeTax,
    "total estimated tax",
  );
  const totalCents = (totalEstimatedTax.num * 100n) / totalEstimatedTax.denom;
  const baseCents = totalCents / 4n;
  const remainderCents = totalCents % 4n;
  const quarterAmounts = [baseCents, baseCents, baseCents, baseCents + remainderCents];
  const quarterlyInstallments: SelfEmployedQuarterlyInstallment[] = [
    {
      quarter: "Q1",
      dueDate: `${taxYear}-04-15`,
      dueDateLabel: "Apr 15",
      amount: ratFromCents(quarterAmounts[0]!),
    },
    {
      quarter: "Q2",
      dueDate: `${taxYear}-06-15`,
      dueDateLabel: "Jun 15",
      amount: ratFromCents(quarterAmounts[1]!),
    },
    {
      quarter: "Q3",
      dueDate: `${taxYear}-09-15`,
      dueDateLabel: "Sep 15",
      amount: ratFromCents(quarterAmounts[2]!),
    },
    {
      quarter: "Q4",
      dueDate: `${taxYear + 1}-01-15`,
      dueDateLabel: "Jan 15",
      amount: ratFromCents(quarterAmounts[3]!),
    },
  ];
  const louisianaProvisional =
    "provisional" in tables.louisiana && tables.louisiana.provisional === true;
  const louisianaProvisionalReason =
    louisianaProvisional && "provisionalReason" in tables.louisiana
      ? String(tables.louisiana.provisionalReason)
      : undefined;
  return {
    taxRuleVersion,
    taxYear,
    filingStatus,
    rate,
    standardDeduction,
    netSelfEmploymentIncome,
    taxableIncome,
    estimatedTax: louisianaIncomeTax,
    louisianaIncomeTax,
    seBase,
    ssTax,
    medicareTax,
    additionalMedicareTax,
    seTaxTotal,
    halfSeDeduction,
    federalAgi,
    federalStandardDeduction,
    federalTaxableIncome,
    federalIncomeTax,
    totalEstimatedTax,
    quarterlyInstallments,
    ...(louisianaProvisional
      ? {
          louisianaProvisional: true,
          ...(louisianaProvisionalReason !== undefined
            ? { louisianaProvisionalReason }
            : {}),
        }
      : {}),
    disclaimer: "ESTIMATE ONLY — CONSULT CPA",
  };
}

export const calcSelfEmployedTax = calculateSelfEmployedTax;
export const estimateSelfEmployedTax = calculateSelfEmployedTax;
export { createTaxParamsSnapshot };
export type { TaxParamsSnapshot };
export { TAX_CODES };
