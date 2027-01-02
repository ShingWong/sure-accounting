// SPDX-License-Identifier: MIT
// Shared UI helpers using the shared safe DOM factory from @shing.wong/sure-ui.
// No local DOM factory and no HTML sinks live here.

import { h, replaceChildren, showNotification } from "@shing.wong/sure-ui";
import { formatRat, formatRatFixed, RAT_ZERO } from "./rational.ts";

export type RationalWire = { num: string; denom: string };

export function formatRational(value: RationalWire | undefined | null, decimals = 2): string {
  if (!value) return formatRatFixed(RAT_ZERO, decimals);
  return formatRat(value, decimals);
}

export function formatDate(value: string | null | undefined): string {
  return value ? value.slice(0, 10) : "";
}

export function activeCompany(session: any): Record<string, any> | undefined {
  return Array.isArray(session?.companies)
    ? session.companies.find((company: any) => company.id === session.activeCompanyId)
    : undefined;
}

export function isDemoSession(session: any): boolean {
  return Boolean(activeCompany(session)?.isDemo);
}

export function activeRoles(session: any): string[] {
  const active = activeCompany(session);
  const roles = active?.roles ?? session?.user?.roles ?? [];
  return Array.isArray(roles) ? roles.map(String) : [];
}

export function hasAnyRole(session: any, allowed: string[]): boolean {
  if (!session?.authActive) return true;
  const roles = activeRoles(session);
  if (roles.includes("system_admin")) return true;
  return roles.some((role) => allowed.includes(role));
}

export function canSubledgers(session: any): boolean {
  if (!session?.modules?.subledgers) return false;
  return hasAnyRole(session, ["company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor", "agent_scoped"]);
}

export function canReportRead(session: any): boolean {
  if (session?.modules && session.modules.reports === false) return false;
  return hasAnyRole(session, ["company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor", "agent_scoped"]);
}

export function canWormVerify(session: any): boolean {
  if (!session?.modules?.worm) return false;
  if (isDemoSession(session)) return false;
  if (!session.authActive) return true;
  const roles = activeRoles(session);
  if (roles.includes("system_admin")) return true;
  if (roles.includes("agent_scoped")) return false;
  return roles.some((role) => ["company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor"].includes(role));
}

export function canWormConfigure(session: any): boolean {
  if (!canWormVerify(session)) return false;
  return hasAnyRole(session, ["company_owner"]);
}

export function canBackupRun(session: any): boolean {
  return canWormConfigure(session);
}

export function canCompanyManage(session: any): boolean {
  return hasAnyRole(session, ["company_owner"]);
}

export function canAccountManage(session: any): boolean {
  return hasAnyRole(session, ["company_owner", "controller"]);
}

export const canPeriodManage = canAccountManage;

export function isSystemAdminSession(session: any): boolean {
  if (!session?.authActive) return true;
  return activeRoles(session).includes("system_admin");
}

export function canDemoRead(session: any): boolean {
  if (!session?.authActive) return true;
  if (isSystemAdminSession(session)) return true;
  if (!hasAnyRole(session, ["company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor"])) return false;
  const companies = Array.isArray(session.companies) ? session.companies : [];
  return companies.some(
    (company: any) => company?.isDemo === true && Array.isArray(company.roles) && company.roles.length > 0,
  );
}

export function canDemoAdmin(session: any): boolean {
  if (!session?.authActive) return true;
  return isSystemAdminSession(session);
}

export function canCustomerManage(session: any): boolean {
  return Boolean(session?.modules?.subledgers) && hasAnyRole(session, ["ap_ar_clerk", "bookkeeper", "controller", "company_owner"]);
}

export const canVendorManage = canCustomerManage;

export function canInvoiceManage(session: any): boolean {
  return Boolean(session?.modules?.subledgers) && hasAnyRole(session, ["ap_ar_clerk", "bookkeeper", "controller", "company_owner"]);
}

export const canBillManage = canInvoiceManage;

export function canPaymentManage(session: any): boolean {
  return Boolean(session?.modules?.subledgers) && hasAnyRole(session, ["ap_ar_clerk", "bookkeeper", "controller", "company_owner"]);
}

export function canJournalDraft(session: any): boolean {
  return hasAnyRole(session, ["ap_ar_clerk", "bookkeeper", "controller", "company_owner", "agent_scoped"]);
}

export function canJournalApprove(session: any): boolean {
  return hasAnyRole(session, ["controller", "company_owner"]);
}

export const canJournalPost = canJournalApprove;

/** Roles holding report:export (controller / company_owner / system_admin). */
export function canReportExport(session: any): boolean {
  if (!session?.authActive) return true;
  return hasAnyRole(session, ["controller", "company_owner"]);
}

/** GnuCash import requires account:manage + journal:post. */
export function canGnucashImport(session: any): boolean {
  return canAccountManage(session) && canJournalPost(session);
}

/** GnuCash screen visibility: export or import authority, module enabled. */
export function canGnucashAccess(session: any): boolean {
  if (session?.modules?.gnucash === false) return false;
  return canReportExport(session) || canGnucashImport(session);
}

/** QuickBooks import requires account:manage + journal:post. */
export function canQuickbooksImport(session: any): boolean {
  return canAccountManage(session) && canJournalPost(session);
}

/** QuickBooks screen visibility: export or import authority, module enabled. */
export function canQuickbooksAccess(session: any): boolean {
  if (session?.modules?.quickbooks === false) return false;
  return canReportExport(session) || canQuickbooksImport(session);
}

export function canBankManage(session: any): boolean {
  return Boolean(session?.modules?.subledgers) && hasAnyRole(session, ["bookkeeper", "controller", "company_owner"]);
}

export function canFxManage(session: any): boolean {
  return Boolean(session?.modules?.subledgers) && hasAnyRole(session, ["bookkeeper", "controller", "company_owner"]);
}

export const canBudgetManage = canFxManage;
export const canScheduledManage = canFxManage;
export const canDimensionManage = canFxManage;

export function canAiRead(session: any): boolean {
  if (!session?.modules?.ai) return false;
  return hasAnyRole(session, ["auditor", "ap_ar_clerk", "bookkeeper", "controller", "company_owner"]);
}

export function canAiManage(session: any): boolean {
  if (!session?.modules?.ai) return false;
  return hasAnyRole(session, ["ap_ar_clerk", "bookkeeper", "controller", "company_owner"]);
}

function optionalModuleEnabled(session: any, key: "inventory" | "payroll" | "projects" | "selfEmployedTax"): boolean {
  return session?.companyModules?.[key] === true;
}

/** Cross-company owner portfolio rollup (report:read roles; nav also checks >=2 companies). */
export function canPortfolioRead(session: any): boolean {
  return hasAnyRole(session, ["company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor", "agent_scoped"]);
}

export function canInventoryRead(session: any): boolean {
  return optionalModuleEnabled(session, "inventory") &&
    hasAnyRole(session, ["company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor", "agent_scoped"]);
}

export function canInventoryManage(session: any): boolean {
  return optionalModuleEnabled(session, "inventory") &&
    hasAnyRole(session, ["company_owner", "controller", "bookkeeper", "ap_ar_clerk"]);
}

export function canInventoryAdjust(session: any): boolean {
  return optionalModuleEnabled(session, "inventory") &&
    hasAnyRole(session, ["company_owner", "controller"]);
}

export function canProjectRead(session: any): boolean {
  return optionalModuleEnabled(session, "projects") &&
    hasAnyRole(session, ["company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor", "agent_scoped"]);
}

export function canProjectManage(session: any): boolean {
  return optionalModuleEnabled(session, "projects") &&
    hasAnyRole(session, ["company_owner", "controller", "bookkeeper", "ap_ar_clerk"]);
}

export function canProjectApprove(session: any): boolean {
  return optionalModuleEnabled(session, "projects") &&
    hasAnyRole(session, ["company_owner", "controller"]);
}

export function canProjectBill(session: any): boolean {
  return optionalModuleEnabled(session, "projects") &&
    hasAnyRole(session, ["company_owner", "controller"]);
}

export function canCommissionRead(session: any): boolean {
  return optionalModuleEnabled(session, "projects") &&
    hasAnyRole(session, ["company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor", "payroll_clerk", "payroll_approver"]);
}

export function canCommissionApprove(session: any): boolean {
  return optionalModuleEnabled(session, "projects") &&
    hasAnyRole(session, ["company_owner", "controller", "payroll_approver"]);
}

export function canPayrollRead(session: any): boolean {
  return optionalModuleEnabled(session, "payroll") &&
    hasAnyRole(session, [
      "company_owner",
      "controller",
      "bookkeeper",
      "ap_ar_clerk",
      "auditor",
      "agent_scoped",
      "payroll_clerk",
      "payroll_approver",
    ]);
}

export function canPayrollPrepare(session: any): boolean {
  return optionalModuleEnabled(session, "payroll") &&
    hasAnyRole(session, ["company_owner", "payroll_clerk"]);
}

export function canPayrollApprove(session: any): boolean {
  return optionalModuleEnabled(session, "payroll") &&
    hasAnyRole(session, ["company_owner", "controller", "payroll_approver"]);
}

export function canPayrollPost(session: any): boolean {
  return optionalModuleEnabled(session, "payroll") &&
    hasAnyRole(session, ["company_owner", "controller", "payroll_approver"]);
}

export function canPayrollExport(session: any): boolean {
  return optionalModuleEnabled(session, "payroll") &&
    hasAnyRole(session, ["company_owner", "controller", "payroll_approver"]);
}

export function canSelfEmployedRead(session: any): boolean {
  return optionalModuleEnabled(session, "selfEmployedTax") &&
    hasAnyRole(session, [
      "company_owner",
      "controller",
      "bookkeeper",
      "ap_ar_clerk",
      "auditor",
      "agent_scoped",
      "payroll_clerk",
      "payroll_approver",
    ]);
}

export function canAiApprove(session: any): boolean {
  if (!session?.modules?.ai) return false;
  return hasAnyRole(session, ["controller", "company_owner"]);
}

export function statusBadge(status: string | null | undefined): HTMLElement {
  const value = String(status ?? "").trim() || "unknown";
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return h("span", { class: `sa-badge sa-badge--${slug}`, "data-status": value }, value);
}

export function section(title: string | null, ...children: Array<Node | string | null | undefined>): HTMLElement {
  return h("section", { class: "sa-section" }, ...(title === null ? [] : [h("h2", null, title)]), ...children);
}

/** Clean one-line workbench header: `Section / Screen Title` left, actions right. */
export function screenHeader(
  sectionLabel: string,
  title: string,
  ...actions: Array<Node | null | undefined>
): HTMLElement {
  return h(
    "header",
    { class: "sa-screen-header" },
    h(
      "div",
      { class: "sa-screen-header__titles" },
      h("span", { class: "sa-screen-header__section" }, sectionLabel),
      h("span", { class: "sa-screen-header__sep", "aria-hidden": "true" }, "/"),
      h("h1", { class: "sa-screen-header__title" }, title),
    ),
    h("div", { class: "sa-screen-header__actions" }, ...actions.filter(Boolean)),
  );
}

/** Tabular-nums monetary cell node for generated data-table rows. */
export function numCell(text: string): HTMLElement {
  return h("span", { class: "sure-num" }, text === "" ? "—" : text);
}

export function actionButton(
  id: string,
  label: string,
  onclick: () => void,
  options: { primary?: boolean; disabled?: boolean; title?: string } = {},
): HTMLButtonElement {
  return h(
    "button",
    {
      id,
      type: "button",
      class: options.primary ? "btn-primary sa-screen-action" : "btn-secondary sa-screen-action",
      disabled: options.disabled === true,
      ...(options.title ? { title: options.title } : {}),
      onclick,
    },
    label,
  ) as HTMLButtonElement;
}

export function muted(text: string): HTMLElement {
  return h("p", { class: "sa-muted" }, text);
}

export function errorLine(message: string): HTMLElement {
  return h("p", { class: "sure-form__error", role: "alert" }, message);
}

let toastSequence = 0;

export function notify(level: "error" | "success" | "info", message: string): void {
  try {
    toastSequence += 1;
    showNotification({
      id: `sa-${Date.now()}-${toastSequence}`,
      mode: "toast",
      level,
      message,
      duration: level === "error" ? 7000 : 3500,
    });
  } catch {
    // notification runtime is optional in non-DOM tests
  }
}

// Each mountForm on a container gets a generation token; renders from a
// superseded form instance become no-ops so a finally-block rerender cannot
// clobber a freshly mounted form (for example after a 409 resync).
const formGenerations = new WeakMap<HTMLElement, symbol>();

export interface FormController {
  getValues: () => Record<string, string>;
  setValues: (values: Record<string, string>) => void;
  rerender: () => void;
  setBusy: (busy: boolean) => void;
}

export function mountForm(
  container: HTMLElement,
  renderForm: (spec: any, options: any) => HTMLElement,
  spec: any,
  options: {
    initial?: Record<string, string>;
    submitLabel?: string;
    layout?: "stack" | "grid" | "inline";
    hideTitle?: boolean;
    onSubmit: (values: Record<string, string>) => Promise<void> | void;
    onCancel?: () => void;
    onChange?: (name: string, value: string) => void;
  },
): FormController {
  let values: Record<string, string> = { ...(options.initial ?? {}) };
  let errors: Record<string, string> = {};
  let busy = false;
  const generation = Symbol("form-generation");
  formGenerations.set(container, generation);

  const render = (): void => {
    if (formGenerations.get(container) !== generation) return;
    const errorBox = h("div", { class: "sa-form-error", role: "status" });
    const form = renderForm(spec, {
      values,
      errors,
      busy,
      ...(options.submitLabel ? { submitLabel: options.submitLabel } : {}),
      ...(options.layout ? { layout: options.layout } : {}),
      ...(options.hideTitle !== undefined ? { hideTitle: options.hideTitle } : {}),
      validate: true,
      onChange: (name: string, value: string) => {
        values[name] = value;
        options.onChange?.(name, value);
      },
      onInvalid: (found: Record<string, string>) => {
        errors = found;
        render();
      },
      onSubmit: async (submitted: Record<string, string>) => {
        values = { ...submitted };
        errors = {};
        busy = true;
        render();
        try {
          await options.onSubmit(values);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          notify("error", message);
        } finally {
          busy = false;
          render();
        }
      },
      ...(options.onCancel ? { onCancel: options.onCancel } : {}),
    });
    replaceChildren(container, form, errorBox);
  };
  render();
  return {
    getValues: () => ({ ...values }),
    setValues(next: Record<string, string>) {
      values = { ...next };
      render();
    },
    rerender: render,
    setBusy(next: boolean) {
      busy = next;
      render();
    },
  };
}

export function showConflictBanner(message: string): void {
  let banner = document.getElementById("sa-conflict-banner");
  if (!banner) {
    banner = h("div", { id: "sa-conflict-banner", class: "sa-banner sa-banner--error", role: "alert" });
    const app = document.getElementById("app");
    if (app) app.prepend(banner);
  }
  banner.hidden = false;
  banner.textContent = message;
}

export function clearConflictBanner(): void {
  const banner = document.getElementById("sa-conflict-banner");
  if (banner) {
    banner.hidden = true;
    banner.textContent = "";
  }
}

export function isConflictError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: number; code?: string };
  return record.status === 409 && (record.code === "E_CONFLICT" || record.code === "CONFLICT");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const LONG_TEXT_FIELD_NAMES = new Set([
  "memo",
  "description",
  "notes",
  "address",
  "billingAddress",
  "shippingAddress",
  "svg",
  "content",
  "csvText",
  "raw",
  "bankContent",
  "scheduleDescription",
  "brandingAddressLines",
  "brandingInvoiceTerms",
  "brandingPaymentInstructions",
  "brandingInvoiceFooter",
  "aiContent",
  "aiQuestion",
]);

const DECIMAL_FIELD_NAMES = new Set([
  "amount",
  "rate",
  "fxRate",
  "budgetAmount",
  "unitPrice",
  "quantity",
  "taxAmount",
  "debit",
  "credit",
  "price",
  "balance",
  "openingBalance",
  "closingBalance",
]);

export function field(name: string, label: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const control = extra.control ?? "text";
  const explicitInputMode = extra.inputMode ?? extra.inputmode;
  const span =
    extra.span !== undefined
      ? extra.span
      : control === "textarea" || LONG_TEXT_FIELD_NAMES.has(name)
        ? "full"
        : undefined;
  const inputMode =
    explicitInputMode !== undefined
      ? explicitInputMode
      : control === "select" || control === "password"
        ? undefined
        : DECIMAL_FIELD_NAMES.has(name)
          ? "decimal"
          : extra.inputType === "number" || extra.type === "integer"
            ? "numeric"
            : undefined;
  return {
    name,
    label,
    help: typeof extra.help === "string" ? extra.help : "",
    group: null,
    required: Boolean(extra.required),
    control,
    inputType: extra.inputType ?? "text",
    type: extra.type ?? "text",
    ...(extra.options ? { options: extra.options } : {}),
    readOnly: Boolean(extra.readOnly),
    secret: false,
    json: false,
    validation: {
      regex: extra.regex ?? null,
      minLength: extra.minLength ?? null,
      maxLength: extra.maxLength ?? null,
    },
    hints: {
      placeholder: extra.placeholder ?? "",
      help: typeof extra.help === "string" ? extra.help : "",
      error: {},
    },
    sanitize: extra.sanitize ?? ["trim"],
    source: null,
    ...(span !== undefined ? { span } : {}),
    ...(inputMode !== undefined ? { inputMode } : {}),
  };
}

export function val(values: Record<string, string>, key: string): string {
  return (values[key] ?? "").trim();
}

export function toBool(value: string): boolean {
  return value === "true" || value === "1" || value === "on";
}
