// SPDX-License-Identifier: MIT
// FormSpec data (not markup) consumed by the sure-factor generated form
// renderers. Field names map to the accounting catalog types.

import { field } from "./helpers.ts";

const ACCOUNT_TYPES = [
  "ASSET", "BANK", "CASH", "RECEIVABLE", "LIABILITY", "CREDIT", "PAYABLE",
  "EQUITY", "INCOME", "EXPENSE", "TRADING", "ROOT",
];

export const ACCOUNTING_ROLES = [
  "bookkeeper",
  "controller",
  "auditor",
  "ap_ar_clerk",
  "company_owner",
  "agent_scoped",
  "system_admin",
  ...(__SURE_PAYROLL_ENABLED__
    ? (["payroll_clerk", "payroll_approver"] as const)
    : ([] as const)),
] as const;

export function loginSpec(): Record<string, unknown> {
  return {
    id: "login",
    title: "Sign in",
    fields: [
      field("email", "Email", { required: true, inputType: "email", type: "email", placeholder: "you@example.com" }),
      field("password", "Password", { required: true, control: "password", inputType: "password", type: "password" }),
    ],
  };
}

export function registerSpec(): Record<string, unknown> {
  return {
    id: "register",
    title: "Create owner account",
    fields: [
      field("displayName", "Display name", { type: "full-name" }),
      field("email", "Email", { required: true, inputType: "email", type: "email", placeholder: "you@example.com" }),
      field("password", "Password", { required: true, control: "password", inputType: "password", type: "password", help: "At least 8 characters with an uppercase letter and digit." }),
    ],
  };
}

export function passwordChangeSpec(): Record<string, unknown> {
  return {
    id: "change-password",
    title: "Change password",
    fields: [
      field("currentPassword", "Current password", { required: true, control: "password", inputType: "password", type: "password" }),
      field("newPassword", "New password", { required: true, control: "password", inputType: "password", type: "password", help: "At least 8 characters with an uppercase letter and digit." }),
      field("confirmPassword", "Confirm new password", { required: true, control: "password", inputType: "password", type: "password" }),
    ],
  };
}

export function mfaSpec(): Record<string, unknown> {
  return {
    id: "mfa",
    title: "Two-factor verification",
    fields: [
      field("code", "Authenticator or recovery code", { required: true, type: "text", placeholder: "123456" }),
    ],
  };
}

export function accountSpec(
  accounts: Array<{ id: string; code: string | null; name: string; archived?: boolean }>,
): Record<string, unknown> {
  const parentOptions: string[] = [];
  for (const account of accounts) {
    if (account.archived) continue;
    parentOptions.push(account.code || account.id);
  }
  return {
    id: "account",
    title: "Account",
    fields: [
      field("code", "Code", { type: "account-code", placeholder: "1000-01", sanitize: ["trim", "uppercase", "stripControl"] }),
      field("name", "Name", { required: true, type: "text" }),
      field("accountType", "Account type", { required: true, control: "select", options: ACCOUNT_TYPES }),
      field("parent", "Parent account", { control: "select", options: parentOptions }),
      field("normalBalance", "Normal balance", { control: "select", options: ["DEBIT", "CREDIT"] }),
      field("placeholder", "Placeholder grouping", { control: "select", options: ["false", "true"] }),
      field("hidden", "Hidden", { control: "select", options: ["false", "true"] }),
      field("description", "Description", { control: "textarea", type: "text" }),
    ],
  };
}

export function coaApplySpec(templates: Array<{ id: string; name: string }>): Record<string, unknown> {
  return {
    id: "coa-apply",
    title: "Apply sample chart of accounts",
    fields: [
      field("templateId", "Template", { required: true, control: "select", options: templates.map((t) => t.id) }),
    ],
  };
}

export function journalMetaSpec(): Record<string, unknown> {
  return {
    id: "journal-meta",
    title: "Journal entry",
    fields: [
      field("postDate", "Post date", { required: true, inputType: "date", type: "date-iso" }),
      field("description", "Description", { control: "textarea", type: "text" }),
      field("num", "Reference", { type: "journal-ref", placeholder: "JE-2026-0001" }),
      field("currency", "Currency", { type: "iso-currency", placeholder: "USD" }),
    ],
  };
}

export function periodOpenSpec(): Record<string, unknown> {
  return {
    id: "period-open",
    title: "Open accounting period",
    fields: [
      field("name", "Period name", { required: true, type: "fiscal-period", placeholder: "2026-01" }),
      field("startDate", "Start date", { required: true, inputType: "date", type: "date-iso" }),
      field("endDate", "End date", { required: true, inputType: "date", type: "date-iso" }),
    ],
  };
}

export function registerQuerySpec(accounts: Array<{ code: string | null; id: string; name?: string }>): Record<string, unknown> {
  const accountOptions = accounts.map((account) => `${account.code ? `${account.code} ` : ""}${account.name ?? ""}`.trim() || account.id);
  return {
    id: "register-query",
    title: "Account register",
    fields: [
      accountOptions.length > 0
        ? field("account", "Account", { required: true, control: "select", options: accountOptions })
        : field("account", "Account code or id", { required: true, type: "account-code" }),
      field("from", "From date", { inputType: "date", type: "date-iso" }),
      field("to", "To date", { inputType: "date", type: "date-iso" }),
      field("statuses", "Status filter", { control: "select", options: ["All posted", "Including pending", "Drafts and posted"] }),
    ],
  };
}

export function trialBalanceSpec(): Record<string, unknown> {
  return {
    id: "trial-balance",
    title: "Trial balance",
    fields: [
      field("asOf", "As of", { inputType: "date", type: "date-iso" }),
      field("currency", "Currency filter", { type: "iso-currency", placeholder: "USD" }),
      field("includeZero", "Include zero balances", { control: "select", options: ["false", "true"] }),
      field("includePending", "Include pending", { control: "select", options: ["false", "true"] }),
    ],
  };
}

export function reportSpec(
  types: Array<{ type: string; title: string }>,
  currencies: Array<{ id: string; mnemonic: string }>,
  defaultCurrency: string,
): Record<string, unknown> {
  return {
    id: "report-query",
    title: "Generate report",
    fields: [
      field("reportType", "Report", {
        required: true,
        control: "select",
        options: types.map((item) => item.type),
      }),
      field("currency", "Currency", {
        control: "select",
        options: currencies.map((item) => item.mnemonic),
      }),
      field("fromDate", "From date", { inputType: "date", type: "date-iso" }),
      field("toDate", "To date", { inputType: "date", type: "date-iso" }),
      field("asOf", "As of", { inputType: "date", type: "date-iso" }),
      field("basis", "Trial balance basis", {
        control: "select",
        options: ["adjusted", "unadjusted", "post-closing"],
      }),
      field("comparative", "Comparative prior period", {
        control: "select",
        options: ["false", "true"],
      }),
    ],
    defaults: {
      reportType: types[0]?.type ?? "",
      currency: defaultCurrency,
      basis: "adjusted",
      comparative: "false",
    },
  };
}

export function userCreateSpec(): Record<string, unknown> {
  return {
    id: "user-create",
    title: "Create user",
    fields: [
      field("email", "Email", { required: true, inputType: "email", type: "email" }),
      field("password", "Temporary password", { required: true, control: "password", inputType: "password", type: "password" }),
      field("displayName", "Display name", { type: "full-name" }),
      field("newRole", "Initial role", {
        required: true,
        control: "select",
        options: [...ACCOUNTING_ROLES],
        help: "Select one initial role; assign additional roles after creating the user.",
      }),
    ],
  };
}

export function roleSpec(): Record<string, unknown> {
  return {
    id: "user-role",
    title: "Change role",
    fields: [
      field("role", "Company role", {
        required: true,
        control: "select",
        options: [...ACCOUNTING_ROLES],
      }),
    ],
  };
}

export function statusSpec(): Record<string, unknown> {
  return {
    id: "user-status",
    title: "Change account status",
    fields: [
      field("status", "Status", { required: true, control: "select", options: ["active", "locked", "disabled"] }),
    ],
  };
}

export function mfaCodeSpec(title: string, fieldName = "code"): Record<string, unknown> {
  return {
    id: "mfa-code",
    title,
    fields: [field(fieldName, "Authenticator code", { required: true, type: "text", placeholder: "123456" })],
  };
}

export function gnucashExportSpec(): Record<string, unknown> {
  return {
    id: "gnucash-export",
    title: "Export GnuCash file",
    fields: [
      field("format", "Format", { required: true, control: "select", options: ["xml", "sqlite"] }),
      field("includeNonPosted", "Include non-posted entries", { control: "select", options: ["false", "true"] }),
    ],
  };
}

export function quickbooksExportSpec(): Record<string, unknown> {
  return {
    id: "quickbooks-export",
    title: "Export QuickBooks files",
    fields: [
      field("format", "Format", {
        required: true,
        control: "select",
        options: [
          "qbo-zip",
          "iif",
          "qbo-coa",
          "qbo-customers",
          "qbo-vendors",
          "qbo-journal",
          "qbo-invoices",
          "qbo-bills",
          "qbo-trial-balance",
        ],
      }),
      field("includeNonPosted", "Include non-posted entries (CSV/ZIP only)", {
        control: "select",
        options: ["false", "true"],
      }),
      field("asOfDate", "As-of date (YYYY-MM-DD, optional)", { type: "text", placeholder: "" }),
    ],
  };
}

export function companySwitchSpec(companies: Array<{ id: string; name: string; isDemo?: boolean }>): Record<string, unknown> {
  return {
    id: "company-switch",
    title: "Active company",
    fields: [
      field("companyId", "Company", {
        required: true,
        control: "select",
        options: companies.map((company) => `${company.name}${company.isDemo ? " [DEMO]" : ""} (${company.id})`),
      }),
    ],
  };
}

export function companyCreateSpec(): Record<string, unknown> {
  return {
    id: "company-create",
    title: "Create company",
    fields: [
      field("newCompanyId", "Company id", {
        required: true,
        type: "text",
        maxLength: 63,
        placeholder: "my-company",
        help: "Lowercase letters, digits and hyphens; cannot reuse example-company.",
      }),
      field("newCompanySlug", "Company slug", { required: true, type: "text", maxLength: 63, placeholder: "my-company" }),
      field("newCompanyLegalName", "Legal name", { required: true, type: "text", maxLength: 200 }),
      field("newCompanyBaseCurrency", "Base currency", {
        required: true,
        type: "iso-currency",
        maxLength: 3,
        placeholder: "USD",
        regex: "^[A-Z]{3}$",
        sanitize: ["trim", "uppercase"],
      }),
      field("newCompanyFiscalYearStartMonth", "Fiscal year start month", {
        required: true,
        control: "select",
        options: ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"],
      }),
    ],
  };
}

export function wormVerifySpec(): Record<string, unknown> {
  return {
    id: "worm-verify",
    title: "Verify WORM chain",
    fields: [
      field("wormVerifyMode", "Verification mode", {
        required: true,
        control: "select",
        options: ["db-vs-s3", "s3-only"],
      }),
      field("wormVerifyRetention", "Check Object Lock retention", {
        control: "select",
        options: ["true", "false"],
      }),
    ],
  };
}

export function wormProofSpec(): Record<string, unknown> {
  return {
    id: "worm-proof-export",
    title: "Export WORM proof",
    fields: [
      field("wormProofTx", "Transaction GUID", { required: true, type: "text", placeholder: "transaction id" }),
    ],
  };
}

export function wormBackupSpec(): Record<string, unknown> {
  return {
    id: "worm-backup",
    title: "Create WORM backup",
    fields: [
      field("wormBackupMode", "Backup mode", {
        required: true,
        control: "select",
        options: ["incremental", "full"],
      }),
      field("wormBackupGranularity", "Epoch granularity", {
        required: true,
        control: "select",
        options: ["monthly", "weekly"],
      }),
      field("wormBackupDate", "Backup date (UTC)", { inputType: "date", type: "date-iso" }),
      field("wormBackupRetentionDays", "Retention days", { type: "integer", placeholder: "2555" }),
    ],
  };
}

export function wormRestoreSpec(): Record<string, unknown> {
  return {
    id: "worm-restore",
    title: "Restore WORM backup",
    fields: [
      field("wormRestoreManifest", "Manifest id", { required: true, type: "text" }),
      field("wormRestoreReplay", "Replay post-snapshot events", {
        control: "select",
        options: ["false", "true"],
      }),
      field("wormRestoreSecretKey", "Offline backup secret key JSON (only when HTTP restore is explicitly enabled)", {
        control: "textarea",
        type: "text",
        placeholder: "Optional: paste offline key JSON; the live host never reads server-disk private keys",
      }),
    ],
  };
}
