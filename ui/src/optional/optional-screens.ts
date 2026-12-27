// SPDX-License-Identifier: MIT
// All 11 primary optional screens: Portfolio, Inventory (items, movements,
// counts), Projects (proposals, T&E, commissions), Payroll (runs, employees,
// settings) and Self-Employed Tax. Built only from sure-ui h()/replaceChildren
// and the generated sure-factor table/form renderers with stable #sa-* IDs.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderTable from "../generated/data-table.ts";
import renderForm from "../generated/form.ts";
import { api, rawDownload } from "../api.ts";
import {
  actionButton,
  canCommissionApprove,
  canCommissionRead,
  canInventoryAdjust,
  canInventoryManage,
  canInventoryRead,
  canJournalDraft,
  canPayrollApprove,
  canPayrollExport,
  canPayrollPost,
  canPayrollPrepare,
  canPayrollRead,
  canPortfolioRead,
  canProjectApprove,
  canProjectBill,
  canProjectManage,
  canProjectRead,
  canSelfEmployedRead,
  clearConflictBanner,
  errorMessage,
  formatRational,
  isConflictError,
  mountForm,
  muted,
  notify,
  numCell,
  screenHeader,
  section,
  statusBadge,
  toBool,
  val,
} from "../helpers.ts";
import { openConfirmDialog, openFormDialog } from "../dialogs.ts";
import { consumeFormOpen, defaultDueDate, downloadFromUrl, todayIso } from "../workbench.ts";
import type { ScreenContext, ScreenHandle } from "../screens.ts";
import { getOptionalFormSpec } from "./optional-forms.ts";

type Rec = Record<string, any>;

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(valueOfError(error));
}

function valueOfError(error: unknown): unknown {
  if (error && typeof error === "object" && "code" in error) {
    return `${String((error as { code?: unknown }).code)}: ${errorMessage(error)}`;
  }
  return errorMessage(error);
}

function notifyError(error: unknown): void {
  notify("error", errText(error));
}

function ratString(value: unknown, decimals = 2): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "object" && value !== null && "num" in value && "denom" in value) {
    try {
      return formatRational(value as { num: string; denom: string }, decimals);
    } catch {
      return `${String((value as Rec).num)}/${String((value as Rec).denom)}`;
    }
  }
  return String(value);
}

function resolveBy(
  raw: string,
  items: readonly Rec[],
  matches: (item: Rec, needle: string) => boolean,
): string {
  const needle = raw.trim();
  if (!needle) return "";
  const found = items.find((item) => matches(item, needle));
  return found ? String(found.id) : needle;
}

function matchIdOrCode(item: Rec, needle: string): boolean {
  const lower = needle.toLowerCase();
  return (
    String(item.id ?? "").toLowerCase() === lower ||
    String(item.code ?? "").toLowerCase() === lower ||
    String(item.sku ?? "").toLowerCase() === lower ||
    String(item.empNo ?? "").toLowerCase() === lower ||
    String(item.name ?? "").toLowerCase() === lower ||
    String(item.proposalNumber ?? "").toLowerCase() === lower ||
    String(item.runNumber ?? "").toLowerCase() === lower
  );
}

function kpiBar(id: string, items: Array<{ label: string; value: string; meta?: string }>): HTMLElement {
  return h(
    "div",
    { id, class: "sure-money-bar sa-optional-kpis" },
    ...items.map((item) =>
      h(
        "div",
        { class: "sure-money-bar__tile sure-money-bar__tile--static" },
        h("span", { class: "sure-money-bar__label" }, item.label),
        h("span", { class: "sure-money-bar__value sure-num" }, item.value),
        h("span", { class: "sure-money-bar__meta" }, item.meta ?? ""),
      ),
    ),
  );
}

function dataTable(
  id: string,
  options: {
    columns: Array<{ name: string; label: string; numeric?: boolean }>;
    rows: Rec[];
    emptyText: string;
    selectedId?: string | null;
    onRowClick?: (row: Rec) => void;
  },
): HTMLElement {
  const host = h("div", { id, class: "sa-table-wrap" });
  const rows = options.rows.map((row, index) => ({ ...row, __id: row.id ?? `row-${index}` }));
  replaceChildren(
    host,
    renderTable({
      columns: options.columns,
      rows,
      idKey: "__id",
      selectedId: options.selectedId ?? null,
      emptyText: options.emptyText,
      ...(options.onRowClick ? { onRowClick: (row: Rec) => options.onRowClick?.(row) } : {}),
    }) as HTMLElement,
  );
  return host;
}

async function openOptionalForm(
  ctx: ScreenContext,
  formId: string,
  options: {
    title?: string;
    initial?: Record<string, string>;
    submitLabel?: string;
    onSubmit: (values: Record<string, string>) => Promise<void>;
  },
): Promise<void> {
  const spec = getOptionalFormSpec(formId);
  if (!spec) {
    notify("error", `Form ${formId} is unavailable.`);
    return;
  }
  const dialogTitle = options.title ?? String(spec.title ?? formId);
  await openFormDialog({
    title: dialogTitle,
    spec,
    initial: options.initial ?? {},
    submitLabel: options.submitLabel ?? dialogTitle,
    layout: "grid",
    onSubmit: async (values) => {
      try {
        await options.onSubmit(values);
        clearConflictBanner();
      } catch (error) {
        if (isConflictError(error)) {
          await ctx.resync(error, async () => undefined);
          return;
        }
        throw error;
      }
    },
  });
}

function selectedLabel(value: string | undefined, fallback: string): string {
  const text = String(value ?? "").trim();
  return text || fallback;
}

// ─────────────────────────────────────────────────────────────── Portfolio
export function portfolioScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const kpiHost = h("div");
  const tableHost = h("div", { id: "sa-portfolio-table", class: "sa-table-wrap" });
  const messageHost = h("p", { class: "sa-muted", role: "status" });
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const load = async (): Promise<void> => {
    if (!canPortfolioRead(ctx.session)) {
      replaceChildren(tableHost, muted("Portfolio requires report:read."));
      return;
    }
    try {
      const data = await api<{ companies?: Rec[] }>("/api/portfolio");
      if (disposed) return;
      const companies = Array.isArray(data.companies) ? data.companies : [];
      const modules = new Set<string>();
      let totalRuns = 0;
      let totalEmployees = 0;
      let totalInventoryValue = 0;
      for (const company of companies) {
        for (const key of ["inventory", "payroll", "projects"]) {
          if (company.enabledModules?.[key]) modules.add(key);
        }
        const inv = company.summary?.inventory;
        if (inv) totalInventoryValue += Number(String(inv.totalInventoryCost?.num ?? "0")) / 100;
        const pay = company.summary?.payroll;
        if (pay) {
          totalRuns += Number(pay.postedRunCount ?? 0);
          totalEmployees += Number(pay.activeEmployeeCount ?? 0);
        }
      }
      replaceChildren(
        kpiHost,
        kpiBar("sa-portfolio-kpis", [
          { label: "Companies", value: String(companies.length), meta: "Visible to your memberships" },
          { label: "Active module sets", value: String(modules.size), meta: [...modules].join(", ") || "None" },
          { label: "W-2 employees", value: String(totalEmployees), meta: "Across payroll-enabled companies" },
          { label: "Posted payroll runs", value: String(totalRuns), meta: "Portfolio payroll activity" },
        ]),
      );
      const rows = companies.map((company) => ({
        id: String(company.companyId ?? ""),
        name: String(company.name ?? company.companyId ?? ""),
        type: company.isDemo ? statusBadge("demo") : statusBadge("production"),
        modules: ["inventory", "payroll", "projects"]
          .filter((key) => company.enabledModules?.[key])
          .join(", ") || "core",
        employees: String(company.summary?.payroll?.activeEmployeeCount ?? "—"),
        runs: String(company.summary?.payroll?.postedRunCount ?? "—"),
        inventory: company.summary?.inventory
          ? ratString(company.summary.inventory.totalInventoryCost)
          : "—",
        projects: company.summary?.projects?.commissionCount !== undefined
          ? String(company.summary.projects.commissionCount)
          : "—",
      }));
      const switchHost = h("div", { class: "sa-form__actions sa-portfolio-switcher" });
      for (const company of companies) {
        const companyId = String(company.companyId ?? "");
        if (!companyId) continue;
        switchHost.appendChild(
          h(
            "button",
            {
              type: "button",
              class: companyId === ctx.session.activeCompanyId ? "btn-primary" : "btn-secondary",
              "data-portfolio-switch": companyId,
              onclick: async () => {
                try {
                  await ctx.setActiveCompany(companyId);
                } catch (error) {
                  notifyError(error);
                }
              },
            },
            `Open ${String(company.name ?? companyId)}`,
          ),
        );
      }
      replaceChildren(
        tableHost,
        renderTable({
          columns: [
            { name: "name", label: "Company" },
            { name: "type", label: "Mode" },
            { name: "modules", label: "Effective modules" },
            { name: "employees", label: "Employees", numeric: true },
            { name: "runs", label: "Posted runs", numeric: true },
            { name: "inventory", label: "Inventory value", numeric: true },
            { name: "projects", label: "Commissions", numeric: true },
          ],
          rows: rows.map((row, index) => ({ ...row, __id: row.id || `portfolio-${index}` })),
          idKey: "__id",
          emptyText: "No companies are visible for this portfolio.",
        }) as HTMLElement,
      );
      replaceChildren(switchHost);
      for (const company of companies) {
        const companyId = String(company.companyId ?? "");
        if (!companyId) continue;
        switchHost.appendChild(
          h(
            "button",
            {
              type: "button",
              class: companyId === ctx.session.activeCompanyId ? "btn-primary" : "btn-secondary",
              "data-portfolio-switch": companyId,
              onclick: async () => {
                try {
                  await ctx.setActiveCompany(companyId);
                } catch (error) {
                  notifyError(error);
                }
              },
            },
            `Open ${String(company.name ?? companyId)}`,
          ),
        );
      }
      messageHost.textContent = `${companies.length} companies aggregated from host portfolio orchestration.`;
      replaceChildren(tableHost, h("div", { class: "sa-table-wrap" }, renderTable({
        columns: [
          { name: "name", label: "Company" },
          { name: "type", label: "Mode" },
          { name: "modules", label: "Effective modules" },
          { name: "employees", label: "Employees", numeric: true },
          { name: "runs", label: "Posted runs", numeric: true },
          { name: "inventory", label: "Inventory value", numeric: true },
          { name: "projects", label: "Commissions", numeric: true },
        ],
        rows: rows.map((row, index) => ({ ...row, __id: row.id || `portfolio-${index}` })),
        idKey: "__id",
        emptyText: "No companies are visible for this portfolio.",
      }) as HTMLElement), switchHost);
      void totalInventoryValue;
    } catch (error) {
      if (disposed) return;
      replaceChildren(tableHost, muted(errText(error)));
      messageHost.textContent = errText(error);
    }
  };

  replaceChildren(
    root,
    screenHeader("Portfolio", "Company Portfolio"),
    kpiHost,
    section(
      "Owner portfolio",
      muted("Cross-company KPIs and drill-in for every company you can read. Production defaults to core; optional modules are per-company."),
      messageHost,
      tableHost,
    ),
  );
  void load();
  return { element: root };
}

// ─────────────────────────────────────────────────────── Inventory items
export function inventoryItemsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const kpiHost = h("div");
  const itemsHost = h("div");
  const detailHost = h("div", { id: "sa-inv-item-drawer", class: "sa-optional-detail" });
  const messageHost = h("p", { class: "sa-muted", role: "status" });
  let disposed = false;
  let items: Rec[] = [];
  let stock: Rec[] = [];
  let locations: Rec[] = [];
  let accounts: Rec[] = [];
  let vendors: Rec[] = [];
  let selectedId: string | null = null;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const load = async (): Promise<void> => {
    try {
      const [itemsData, stockData, locData, accountsData, vendorsData] = await Promise.all([
        api<{ items?: Rec[] }>("/api/inventory/items"),
        api<{ stock?: Rec[] }>("/api/inventory/stock"),
        api<{ locations?: Rec[] }>("/api/inventory/locations"),
        api<{ accounts?: Rec[] }>("/api/accounts?includeArchived=true"),
        api<{ vendors?: Rec[] }>("/api/vendors?includeArchived=true&limit=1000").catch(() => ({ vendors: [] })),
      ]);
      if (disposed) return;
      items = itemsData.items ?? [];
      stock = stockData.stock ?? [];
      locations = locData.locations ?? [];
      accounts = accountsData.accounts ?? [];
      vendors = vendorsData.vendors ?? [];
      if (selectedId && !items.some((item) => item.id === selectedId)) selectedId = null;
      renderAll();
      const pending = consumeFormOpen();
      if (pending === "inventory-item") openNewItem();
      else if (pending === "inventory-receipt") openReceive();
    } catch (error) {
      if (disposed) return;
      replaceChildren(itemsHost, muted(errText(error)));
      messageHost.textContent = errText(error);
    }
  };

  const accountInitial = (code: string, fallbackType = ""): string =>
    String(
      accounts.find((account) => String(account.code) === code)?.id ??
        accounts.find((account) => fallbackType && account.accountType === fallbackType)?.id ??
        "",
    );

  const openNewItem = (): void => {
    if (!canInventoryManage(ctx.session)) {
      notify("error", "Creating items requires inventory:manage.");
      return;
    }
    void openOptionalForm(ctx, "inv-item", {
      title: "New inventory item",
      submitLabel: "Create item",
      initial: {
        itemType: "consumable",
        uom: "each",
        costingMethod: "wac",
        trackSerials: "false",
        defaultCost: "0",
        unitPrice: "0",
        reorderPoint: "0",
        reorderQty: "0",
        assetAccountId: accountInitial("1200", "ASSET"),
        cogsAccountId: accountInitial("5010", "EXPENSE"),
        revenueAccountId: accountInitial("4010", "INCOME"),
        preferredVendorId: String(vendors[0]?.id ?? ""),
      },
      onSubmit: async (values) => {
        const body: Rec = {
          sku: val(values, "sku"),
          name: val(values, "name"),
          itemType: val(values, "itemType") || "consumable",
          uom: selectedLabel(val(values, "uom"), "each"),
          costingMethod: val(values, "costingMethod") || "wac",
          trackSerials: toBool(val(values, "trackSerials")),
          defaultCost: selectedLabel(val(values, "defaultCost"), "0"),
          unitPrice: selectedLabel(val(values, "unitPrice"), "0"),
          reorderPoint: selectedLabel(val(values, "reorderPoint"), "0"),
          reorderQty: selectedLabel(val(values, "reorderQty"), "0"),
          assetAccountId: resolveBy(val(values, "assetAccountId"), accounts, matchIdOrCode),
          cogsAccountId: resolveBy(val(values, "cogsAccountId"), accounts, matchIdOrCode),
        };
        if (val(values, "revenueAccountId")) body.revenueAccountId = resolveBy(val(values, "revenueAccountId"), accounts, matchIdOrCode);
        if (val(values, "preferredVendorId")) body.preferredVendorId = resolveBy(val(values, "preferredVendorId"), vendors, matchIdOrCode);
        if (val(values, "description")) body.description = val(values, "description");
        await api("/api/inventory/items", { method: "POST", body });
        notify("success", "Inventory item created.");
        await load();
      },
    });
  };

  const openReceive = (): void => {
    if (!canInventoryManage(ctx.session)) {
      notify("error", "Receiving stock requires inventory:manage.");
      return;
    }
    const offset = accountInitial("2110") || accountInitial("2100") || accountInitial("", "LIABILITY");
    void openOptionalForm(ctx, "inv-receive", {
      title: "Receive inventory",
      submitLabel: "Receive stock",
      initial: {
        itemId: String(items[0]?.id ?? ""),
        locationId: String(locations[0]?.id ?? ""),
        movementDate: todayIso(),
        quantity: "1",
        unitCost: "10",
        offsetAccountId: offset,
      },
      onSubmit: async (values) => {
        const serialNumbers = val(values, "serialNumbers")
          .split(/\r?\n|,/)
          .map((entry) => entry.trim())
          .filter(Boolean);
        await api("/api/inventory/receipts", {
          method: "POST",
          body: {
            itemId: resolveBy(val(values, "itemId"), items, matchIdOrCode),
            locationId: resolveBy(val(values, "locationId"), locations, matchIdOrCode),
            movementDate: val(values, "movementDate") || todayIso(),
            quantity: val(values, "quantity"),
            unitCost: val(values, "unitCost"),
            offsetAccountId: resolveBy(val(values, "offsetAccountId"), accounts, matchIdOrCode),
            ...(serialNumbers.length > 0 ? { serialNumbers } : {}),
            ...(val(values, "memo") ? { memo: val(values, "memo") } : {}),
          },
        });
        notify("success", "Inventory received and posted to GL.");
        await load();
      },
    });
  };

  const openTransfer = (): void => {
    if (!canInventoryManage(ctx.session)) {
      notify("error", "Transfers require inventory:manage.");
      return;
    }
    void openOptionalForm(ctx, "inv-transfer", {
      title: "Transfer inventory",
      submitLabel: "Transfer stock",
      initial: {
        itemId: String(items[0]?.id ?? ""),
        fromLocationId: String(locations[0]?.id ?? ""),
        toLocationId: String(locations[1]?.id ?? locations[0]?.id ?? ""),
        movementDate: todayIso(),
        quantity: "1",
      },
      onSubmit: async (values) => {
        await api("/api/inventory/transfers", {
          method: "POST",
          body: {
            itemId: resolveBy(val(values, "itemId"), items, matchIdOrCode),
            fromLocationId: resolveBy(val(values, "fromLocationId"), locations, matchIdOrCode),
            toLocationId: resolveBy(val(values, "toLocationId"), locations, matchIdOrCode),
            movementDate: val(values, "movementDate") || todayIso(),
            quantity: val(values, "quantity"),
            ...(val(values, "serialId") ? { serialId: val(values, "serialId") } : {}),
            ...(val(values, "memo") ? { memo: val(values, "memo") } : {}),
          },
        });
        notify("success", "Inventory transfer posted.");
        await load();
      },
    });
  };

  const openEditItem = (): void => {
    const item = items.find((entry) => entry.id === selectedId);
    if (!item) {
      notify("info", "Select an inventory item first.");
      return;
    }
    if (!canInventoryManage(ctx.session)) {
      notify("error", "Editing items requires inventory:manage.");
      return;
    }
    void openOptionalForm(ctx, "inv-item", {
      title: `Edit ${String(item.name ?? item.sku ?? "item")}`,
      submitLabel: "Save item",
      initial: {
        sku: String(item.sku ?? ""),
        name: String(item.name ?? ""),
        itemType: String(item.itemType ?? "consumable"),
        uom: String(item.uom ?? "each"),
        costingMethod: String(item.costingMethod ?? "wac"),
        trackSerials: item.trackSerials ? "true" : "false",
        defaultCost: String(item.defaultCost?.num ?? item.defaultCost ?? "0"),
        unitPrice: String(item.unitPrice?.num ?? item.unitPrice ?? "0"),
        reorderPoint: String(item.reorderPoint?.num ?? item.reorderPoint ?? "0"),
        reorderQty: String(item.reorderQty?.num ?? item.reorderQty ?? "0"),
        assetAccountId: String(item.assetAccountId ?? ""),
        cogsAccountId: String(item.cogsAccountId ?? ""),
        revenueAccountId: String(item.revenueAccountId ?? ""),
        preferredVendorId: String(item.preferredVendorId ?? ""),
        description: String(item.description ?? ""),
      },
      onSubmit: async (values) => {
        await api(`/api/inventory/items/${encodeURIComponent(String(item.id))}`, {
          method: "PATCH",
          body: {
            expectedVersion: item.version,
            sku: val(values, "sku"),
            name: val(values, "name"),
            itemType: val(values, "itemType"),
            uom: selectedLabel(val(values, "uom"), "each"),
            costingMethod: val(values, "costingMethod"),
            trackSerials: toBool(val(values, "trackSerials")),
            defaultCost: val(values, "defaultCost"),
            unitPrice: val(values, "unitPrice"),
            reorderPoint: val(values, "reorderPoint"),
            reorderQty: val(values, "reorderQty"),
            assetAccountId: resolveBy(val(values, "assetAccountId"), accounts, matchIdOrCode),
            cogsAccountId: resolveBy(val(values, "cogsAccountId"), accounts, matchIdOrCode),
            revenueAccountId: val(values, "revenueAccountId")
              ? resolveBy(val(values, "revenueAccountId"), accounts, matchIdOrCode)
              : null,
            preferredVendorId: val(values, "preferredVendorId")
              ? resolveBy(val(values, "preferredVendorId"), vendors, matchIdOrCode)
              : null,
            description: val(values, "description") || null,
          },
        });
        notify("success", "Inventory item updated.");
        await load();
      },
    });
  };

  const renderDetail = (): void => {
    const item = items.find((entry) => entry.id === selectedId) ?? null;
    if (!item) {
      replaceChildren(
        detailHost,
        h("h3", null, "Item detail"),
        muted("Select an inventory item row to inspect stock, costing and edit actions."),
        h(
          "div",
          { class: "sa-form__actions" },
          actionButton("sa-inv-edit-item", "Edit item", openEditItem, { disabled: true }),
        ),
      );
      return;
    }
    const stockRows = stock.filter((entry) => String(entry.itemId) === String(item.id));
    const onHand = stockRows.reduce((sum, entry) => addNumber(sum, entry.qtyOnHand), 0);
    replaceChildren(
      detailHost,
      h("h3", null, `${String(item.sku ?? "")} · ${String(item.name ?? "")}`),
      muted(
        `Type ${String(item.itemType ?? "")} · costing ${String(item.costingMethod ?? "")} · serials ${item.trackSerials ? "yes" : "no"} · on hand ${onHand} across ${stockRows.length} location(s)`,
      ),
      dataTable("sa-inv-item-stock-table", {
        columns: [
          { name: "locationId", label: "Location ID" },
          { name: "qtyOnHandDisplay", label: "On hand", numeric: true },
          { name: "qtyReservedDisplay", label: "Reserved", numeric: true },
          { name: "availableDisplay", label: "Available", numeric: true },
          { name: "totalCostDisplay", label: "Cost", numeric: true },
        ],
        rows: stockRows.map((entry) => {
          const qty = ratToNumber(entry.qtyOnHand);
          const reserved = ratToNumber(entry.qtyReserved);
          return {
            id: String(entry.id ?? `${entry.itemId}-${entry.locationId}`),
            locationId: String(entry.locationId ?? ""),
            qtyOnHandDisplay: ratString(entry.qtyOnHand),
            qtyReservedDisplay: ratString(entry.qtyReserved),
            availableDisplay: ratString(qty - reserved),
            totalCostDisplay: ratString(entry.totalCost),
          };
        }),
        emptyText: "No stock rows for this item yet.",
      }),
      h(
        "div",
        { class: "sa-form__actions" },
        actionButton("sa-inv-edit-item", "Edit item", openEditItem, {
          primary: true,
          disabled: !canInventoryManage(ctx.session),
        }),
      ),
    );
  };

  const renderAll = (): void => {
    const lowStock = items.filter((item) => {
      const rows = stock.filter((entry) => String(entry.itemId) === String(item.id));
      if (rows.length === 0) return false;
      const threshold = ratToNumber(item.reorderPoint);
      return rows.some((entry) => ratToNumber(entry.qtyOnHand) <= threshold);
    }).length;
    replaceChildren(
      kpiHost,
      kpiBar("sa-inv-kpis", [
        { label: "Items", value: String(items.length), meta: "Active + inactive" },
        { label: "Locations", value: String(locations.length), meta: "Stocking locations" },
        { label: "Stock rows", value: String(stock.length), meta: "Per item/location" },
        { label: "Low stock", value: String(lowStock), meta: "At or below reorder point" },
      ]),
    );
    const rows = items.map((item) => ({
      id: String(item.id),
      sku: String(item.sku ?? ""),
      name: String(item.name ?? ""),
      type: String(item.itemType ?? ""),
      costing: String(item.costingMethod ?? ""),
      serials: item.trackSerials ? "yes" : "no",
      reorderPoint: ratString(item.reorderPoint),
      unitPrice: ratString(item.unitPrice),
      active: item.active ? "active" : "inactive",
    }));
    replaceChildren(
      itemsHost,
      dataTable("sa-inv-items-table", {
        columns: [
          { name: "sku", label: "SKU" },
          { name: "name", label: "Item" },
          { name: "type", label: "Type" },
          { name: "costing", label: "Costing" },
          { name: "serials", label: "Serials" },
          { name: "reorderPoint", label: "Reorder at", numeric: true },
          { name: "unitPrice", label: "Unit price", numeric: true },
          { name: "active", label: "Status" },
        ],
        rows,
        selectedId,
        emptyText: "No inventory items yet.",
        onRowClick: (row: Rec) => {
          selectedId = String(row.id);
          renderAll();
        },
      }),
    );
    renderDetail();
  };

  replaceChildren(
    root,
    screenHeader(
      "Inventory",
      "Inventory Items",
      actionButton("sa-inv-new-item", "+ New Item", openNewItem, {
        primary: true,
        disabled: !canInventoryManage(ctx.session),
      }),
      actionButton("sa-inv-receive", "Receive Stock", openReceive, {
        disabled: !canInventoryManage(ctx.session),
      }),
      actionButton("sa-inv-transfer", "Transfer", openTransfer, {
        disabled: !canInventoryManage(ctx.session),
      }),
    ),
    kpiHost,
    section("Items", muted("Perpetual inventory items, WAC/specific-ID costing and reorder thresholds."), messageHost, itemsHost),
    section("Selected item", detailHost),
  );
  void load();
  return { element: root };
}

// ─────────────────────────────────────────────────── Inventory movements
export function inventoryMovementsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const movementsHost = h("div");
  const serialsHost = h("div");
  const messageHost = h("p", { class: "sa-muted", role: "status" });
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });
  const load = async (): Promise<void> => {
    try {
      const [movementsData, serialsData] = await Promise.all([
        api<{ movements?: Rec[] }>("/api/inventory/movements"),
        api<{ serials?: Rec[] }>("/api/inventory/serials"),
      ]);
      if (disposed) return;
      const movements = movementsData.movements ?? [];
      const serials = serialsData.serials ?? [];
      replaceChildren(
        movementsHost,
        dataTable("sa-inv-movements-table", {
          columns: [
            { name: "movementDate", label: "Date" },
            { name: "movementType", label: "Type" },
            { name: "itemId", label: "Item" },
            { name: "locationId", label: "Location" },
            { name: "qtyDeltaDisplay", label: "Qty", numeric: true },
            { name: "unitCostDisplay", label: "Unit cost", numeric: true },
            { name: "totalCostDisplay", label: "Total cost", numeric: true },
            { name: "memo", label: "Memo" },
          ],
          rows: movements.map((row) => ({
            id: String(row.id),
            movementDate: String(row.movementDate ?? ""),
            movementType: String(row.movementType ?? ""),
            itemId: String(row.itemId ?? ""),
            locationId: String(row.locationId ?? ""),
            qtyDeltaDisplay: ratString(row.qtyDelta),
            unitCostDisplay: ratString(row.unitCost),
            totalCostDisplay: ratString(row.totalCost),
            memo: String(row.memo ?? ""),
          })),
          emptyText: "No inventory movements yet.",
        }),
      );
      replaceChildren(
        serialsHost,
        dataTable("sa-inv-serials-table", {
          columns: [
            { name: "serialNumber", label: "Serial" },
            { name: "itemId", label: "Item" },
            { name: "locationId", label: "Location" },
            { name: "statusBadge", label: "Status" },
            { name: "unitCostDisplay", label: "Unit cost", numeric: true },
            { name: "reservedProposalId", label: "Reserved proposal" },
            { name: "issuedInvoiceId", label: "Issued invoice" },
          ],
          rows: serials.map((row) => ({
            id: String(row.id),
            serialNumber: String(row.serialNumber ?? ""),
            itemId: String(row.itemId ?? ""),
            locationId: String(row.locationId ?? ""),
            statusBadge: statusBadge(String(row.status ?? "")),
            unitCostDisplay: ratString(row.unitCost),
            reservedProposalId: String(row.reservedProposalId ?? ""),
            issuedInvoiceId: String(row.issuedInvoiceId ?? ""),
          })),
          emptyText: "No serialized inventory yet.",
        }),
      );
      messageHost.textContent = `${movements.length} movements · ${serials.length} serials`;
    } catch (error) {
      if (!disposed) replaceChildren(movementsHost, muted(errText(error)));
    }
  };
  replaceChildren(
    root,
    screenHeader("Inventory", "Movements & Serials"),
    messageHost,
    section("Movement ledger", muted("Immutable receipt, issue, transfer, count and reservation movements."), movementsHost),
    section("Serialized equipment", muted("Specific-ID serial lifecycle and links."), serialsHost),
  );
  void load();
  return { element: root };
}

// ────────────────────────────────────────────────────── Inventory counts
export function inventoryCountsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const countsHost = h("div");
  const sheetHost = h("div", { id: "sa-inv-count-sheet", class: "sa-optional-detail" });
  let counts: Rec[] = [];
  let locations: Rec[] = [];
  let accounts: Rec[] = [];
  let selectedId: string | null = null;
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const load = async (): Promise<void> => {
    try {
      const [countData, locationData, accountData] = await Promise.all([
        api<{ counts?: Rec[] }>("/api/inventory/counts"),
        api<{ locations?: Rec[] }>("/api/inventory/locations"),
        api<{ accounts?: Rec[] }>("/api/accounts?includeArchived=true"),
      ]);
      if (disposed) return;
      counts = countData.counts ?? [];
      locations = locationData.locations ?? [];
      accounts = accountData.accounts ?? [];
      if (selectedId && !counts.some((entry) => entry.id === selectedId)) selectedId = null;
      renderAll();
    } catch (error) {
      if (!disposed) replaceChildren(countsHost, muted(errText(error)));
    }
  };

  const openNewCount = (): void => {
    if (!canInventoryManage(ctx.session)) {
      notify("error", "Creating counts requires inventory:manage.");
      return;
    }
    const expenseAccount = String(
      accounts.find((account) => String(account.code) === "5030")?.id ??
        accounts.find((account) => account.accountType === "EXPENSE" && !account.placeholder)?.id ??
        "",
    );
    void openOptionalForm(ctx, "inv-count-meta", {
      title: "New inventory count",
      submitLabel: "Create count",
      initial: {
        locationId: String(locations[0]?.id ?? ""),
        countDate: todayIso(),
        reason: "cycle_count",
        expenseAccountId: expenseAccount,
      },
      onSubmit: async (values) => {
        await api("/api/inventory/counts", {
          method: "POST",
          body: {
            locationId: resolveBy(val(values, "locationId"), locations, matchIdOrCode),
            countDate: val(values, "countDate") || todayIso(),
            reason: val(values, "reason") || "cycle_count",
            expenseAccountId: resolveBy(val(values, "expenseAccountId"), accounts, matchIdOrCode),
            ...(val(values, "memo") ? { memo: val(values, "memo") } : {}),
            lines: [],
          },
        });
        notify("success", "Inventory count draft created.");
        await load();
      },
    });
  };

  const approveSelected = async (): Promise<void> => {
    const count = counts.find((entry) => entry.id === selectedId);
    if (!count) return;
    try {
      await api(`/api/inventory/counts/${encodeURIComponent(String(count.id))}/approve`, {
        method: "POST",
        body: { expectedVersion: count.version },
      });
      notify("success", "Inventory count approved.");
      await load();
    } catch (error) {
      notifyError(error);
    }
  };

  const postSelected = async (): Promise<void> => {
    const count = counts.find((entry) => entry.id === selectedId);
    if (!count) return;
    try {
      await api(`/api/inventory/counts/${encodeURIComponent(String(count.id))}/post`, {
        method: "POST",
        body: {},
      });
      notify("success", "Inventory count posted with adjustment GL.");
      await load();
    } catch (error) {
      notifyError(error);
    }
  };

  const renderSheet = (): void => {
    const count = counts.find((entry) => entry.id === selectedId) ?? null;
    if (!count) {
      replaceChildren(
        sheetHost,
        h("h3", null, "Count sheet"),
        muted("Select a count to review variance lines, approve and post."),
        h(
          "div",
          { class: "sa-form__actions" },
          actionButton("sa-inv-count-approve", "Approve count", () => void approveSelected(), {
            disabled: true,
          }),
          actionButton("sa-inv-count-post", "Post count", () => void postSelected(), {
            disabled: true,
          }),
        ),
      );
      return;
    }
    const lines = Array.isArray(count.lines) ? count.lines : [];
    replaceChildren(
      sheetHost,
      h("h3", null, `Count ${String(count.id)} · ${String(count.reason)} · ${String(count.status)}`),
      muted(`${String(count.countDate)} · location ${String(count.locationId)} · variance ${ratString(count.varianceCost)}`),
      dataTable("sa-inv-count-lines-table", {
        columns: [
          { name: "itemId", label: "Item" },
          { name: "expectedQty", label: "Expected", numeric: true },
          { name: "countedQty", label: "Counted", numeric: true },
          { name: "varianceQty", label: "Variance", numeric: true },
          { name: "varianceCost", label: "Variance cost", numeric: true },
        ],
        rows: lines.map((line) => ({
          id: String(line.id ?? line.itemId),
          itemId: String(line.itemId ?? ""),
          expectedQty: ratString(line.expectedQty),
          countedQty: ratString(line.countedQty),
          varianceQty: ratString(line.varianceQty),
          varianceCost: ratString(line.varianceCost),
        })),
        emptyText: "This count has no variance lines.",
      }),
      h(
        "div",
        { class: "sa-form__actions" },
        actionButton(
          "sa-inv-count-approve",
          "Approve count",
          () => void approveSelected(),
          { disabled: count.status !== "draft" || !canInventoryManage(ctx.session) },
        ),
        actionButton(
          "sa-inv-count-post",
          "Post count",
          () => void postSelected(),
          { primary: true, disabled: count.status !== "approved" || !canInventoryAdjust(ctx.session) },
        ),
      ),
    );
  };

  const renderAll = (): void => {
    replaceChildren(
      countsHost,
      dataTable("sa-inv-counts-table", {
        columns: [
          { name: "id", label: "Count ID" },
          { name: "countDate", label: "Date" },
          { name: "locationId", label: "Location" },
          { name: "reason", label: "Reason" },
          { name: "statusBadge", label: "Status" },
          { name: "varianceDisplay", label: "Variance cost", numeric: true },
        ],
        rows: counts.map((row) => ({
          id: String(row.id),
          countDate: String(row.countDate ?? ""),
          locationId: String(row.locationId ?? ""),
          reason: String(row.reason ?? ""),
          statusBadge: statusBadge(String(row.status ?? "")),
          varianceDisplay: ratString(row.varianceCost),
        })),
        selectedId,
        emptyText: "No inventory counts yet.",
        onRowClick: (row: Rec) => {
          selectedId = String(row.id);
          renderAll();
        },
      }),
    );
    renderSheet();
  };

  replaceChildren(
    root,
    screenHeader(
      "Inventory",
      "Inventory Counts & Waste",
      actionButton("sa-inv-new-count", "+ New Count", openNewCount, {
        primary: true,
        disabled: !canInventoryManage(ctx.session),
      }),
    ),
    section("Counts", muted("Draft, approved and posted cycle/waste counts."), countsHost),
    section("Selected count", sheetHost),
  );
  void load();
  return { element: root };
}

// ─────────────────────────────────────────────────────────────── Proposals
export function proposalsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const kpiHost = h("div");
  const tableHost = h("div");
  const sheetHost = h("div", { id: "sa-proposal-sheet", class: "sa-optional-detail" });
  const drawerHost = h("div", { id: "sa-proposal-drawer", class: "sa-optional-detail" });
  const messageHost = h("p", { class: "sa-muted", role: "status" });
  let proposals: Rec[] = [];
  let customers: Rec[] = [];
  let accounts: Rec[] = [];
  let employees: Rec[] = [];
  let selectedId: string | null = null;
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const load = async (): Promise<void> => {
    try {
      const [proposalData, customerData, accountData, employeeData] = await Promise.all([
        api<{ proposals?: Rec[] }>("/api/projects/proposals"),
        api<{ customers?: Rec[] }>("/api/customers?includeArchived=true&limit=1000"),
        api<{ accounts?: Rec[] }>("/api/accounts?includeArchived=true"),
        ctx.session.companyModules?.payroll
          ? api<{ employees?: Rec[] }>("/api/payroll/employees").catch(() => ({ employees: [] }))
          : Promise.resolve({ employees: [] }),
      ]);
      if (disposed) return;
      proposals = proposalData.proposals ?? [];
      customers = customerData.customers ?? [];
      accounts = accountData.accounts ?? [];
      employees = employeeData.employees ?? [];
      if (selectedId && !proposals.some((entry) => entry.id === selectedId)) selectedId = null;
      renderAll();
      if (consumeFormOpen("proposal")) openNewProposal();
    } catch (error) {
      if (!disposed) replaceChildren(tableHost, muted(errText(error)));
    }
  };

  const openNewProposal = (): void => {
    if (!canProjectManage(ctx.session)) {
      notify("error", "Creating proposals requires project:manage.");
      return;
    }
    const revenue = String(
      accounts.find((account) => String(account.code) === "4020")?.id ??
        accounts.find((account) => account.accountType === "INCOME" && !account.placeholder)?.id ??
        "",
    );
    void openOptionalForm(ctx, "proposal-meta", {
      title: "New proposal",
      submitLabel: "Create proposal",
      initial: {
        proposalNumber: `PROP-${Date.now().toString().slice(-6)}`,
        customerId: String(customers[0]?.id ?? ""),
        salesEmployeeId: String(employees[0]?.id ?? ""),
        equipmentCommPct: "4",
        serviceCommPct: "8",
        issueDate: todayIso(),
        validUntil: defaultDueDate(30),
      },
      onSubmit: async (values) => {
        await api("/api/projects/proposals", {
          method: "POST",
          body: {
            proposalNumber: val(values, "proposalNumber"),
            customerId: resolveBy(val(values, "customerId"), customers, matchIdOrCode),
            title: val(values, "title"),
            ...(val(values, "salesEmployeeId")
              ? { salesEmployeeId: resolveBy(val(values, "salesEmployeeId"), employees, matchIdOrCode) }
              : {}),
            ...(val(values, "equipmentCommPct") ? { equipmentCommPct: val(values, "equipmentCommPct") } : {}),
            ...(val(values, "serviceCommPct") ? { serviceCommPct: val(values, "serviceCommPct") } : {}),
            issueDate: val(values, "issueDate") || todayIso(),
            validUntil: val(values, "validUntil") || defaultDueDate(30),
            ...(val(values, "notes") ? { notes: val(values, "notes") } : {}),
            lines: [
              {
                lineType: "service",
                description: "Project services",
                accountId: revenue,
                quantity: "1",
                unitPrice: "1000",
                unitCost: "0",
                commissionable: true,
              },
            ],
          },
        });
        notify("success", "Proposal created.");
        await load();
      },
    });
  };

  const selected = (): Rec | null => proposals.find((entry) => entry.id === selectedId) ?? null;

  const openWin = (): void => {
    const proposal = selected();
    if (!proposal) return;
    if (!canProjectApprove(ctx.session)) {
      notify("error", "Winning proposals requires project:approve.");
      return;
    }
    void openOptionalForm(ctx, "proposal-win", {
      title: `Win ${String(proposal.proposalNumber)}`,
      submitLabel: "Win proposal",
      initial: { createJob: "true", reserveInventory: "true", jobCode: String(proposal.proposalNumber ?? "").replace(/^PROP/, "JOB") },
      onSubmit: async (values) => {
        await api(`/api/projects/proposals/${encodeURIComponent(String(proposal.id))}/win`, {
          method: "POST",
          body: {
            createJob: toBool(val(values, "createJob")),
            ...(val(values, "jobCode") ? { jobCode: val(values, "jobCode") } : {}),
            jobName: String(proposal.title ?? "Project job"),
            reserveInventory: toBool(val(values, "reserveInventory")),
          },
        });
        notify("success", "Proposal won and job ready.");
        await load();
      },
    });
  };

  const openConvert = (): void => {
    const proposal = selected();
    if (!proposal) return;
    if (!canProjectBill(ctx.session)) {
      notify("error", "Converting proposals requires project:bill.");
      return;
    }
    void openOptionalForm(ctx, "proposal-convert", {
      title: `Convert ${String(proposal.proposalNumber)}`,
      submitLabel: "Create draft invoice",
      initial: {
        issueDate: todayIso(),
        dueDate: defaultDueDate(30),
        includeProposalLines: "true",
        includeUnbilledTime: "true",
        includeUnbilledExpenses: "true",
        issueInventory: "true",
        accrueCommissions: "true",
      },
      onSubmit: async (values) => {
        await api(`/api/projects/proposals/${encodeURIComponent(String(proposal.id))}/convert-invoice`, {
          method: "POST",
          body: {
            issueDate: val(values, "issueDate") || todayIso(),
            dueDate: val(values, "dueDate") || defaultDueDate(30),
            includeProposalLines: toBool(val(values, "includeProposalLines")),
            includeUnbilledTime: toBool(val(values, "includeUnbilledTime")),
            includeUnbilledExpenses: toBool(val(values, "includeUnbilledExpenses")),
            issueInventory: toBool(val(values, "issueInventory")),
            accrueCommissions: toBool(val(values, "accrueCommissions")),
          },
        });
        notify("success", "Draft invoice created; SoD approval/posting still required.");
        await load();
      },
    });
  };

  const printSelected = (): void => {
    const proposal = selected();
    if (!proposal) {
      notify("info", "Select a proposal first.");
      return;
    }
    const params = new URLSearchParams({ format: "html" });
    if (ctx.session.activeCompanyId) params.set("companyId", ctx.session.activeCompanyId);
    if (ctx.session.activeBookId) params.set("bookId", ctx.session.activeBookId);
    window.open(`/api/projects/proposals/${encodeURIComponent(String(proposal.id))}/document?${params.toString()}`, "_blank", "noopener");
  };

  const renderSheet = (): void => {
    const proposal = selected();
    if (!proposal) {
      replaceChildren(
        sheetHost,
        muted("Select a proposal row to view details and win/convert/print actions."),
        h(
          "div",
          { class: "sa-form__actions" },
          actionButton("sa-prop-win", "Win proposal", openWin, { disabled: true }),
          actionButton("sa-prop-convert", "Convert to invoice", openConvert, { disabled: true }),
          actionButton("sa-prop-print", "Print quote", printSelected, { disabled: true }),
        ),
      );
      replaceChildren(drawerHost, muted("No proposal selected."));
      return;
    }
    const lines = Array.isArray(proposal.lines) ? proposal.lines : [];
    replaceChildren(
      sheetHost,
      h("h3", null, `${String(proposal.proposalNumber)} · ${String(proposal.title)}`),
      muted(`${String(proposal.status)} · customer ${String(proposal.customerId)} · total ${ratString(proposal.total)} · valid until ${String(proposal.validUntil)}`),
      dataTable("sa-prop-lines-table", {
        columns: [
          { name: "lineNo", label: "Line" },
          { name: "lineType", label: "Type" },
          { name: "description", label: "Description" },
          { name: "quantity", label: "Qty", numeric: true },
          { name: "unitPrice", label: "Unit price", numeric: true },
          { name: "amount", label: "Amount", numeric: true },
        ],
        rows: lines.map((line) => ({
          id: String(line.id ?? `${proposal.id}-${line.lineNo}`),
          lineNo: String(line.lineNo ?? ""),
          lineType: String(line.lineType ?? ""),
          description: String(line.description ?? ""),
          quantity: ratString(line.quantity),
          unitPrice: ratString(line.unitPrice),
          amount: ratString(line.amount),
        })),
        emptyText: "No proposal lines.",
      }),
      h(
        "div",
        { class: "sa-form__actions" },
        actionButton("sa-prop-win", "Win proposal", openWin, {
          disabled: proposal.status !== "sent" || !canProjectApprove(ctx.session),
        }),
        actionButton("sa-prop-convert", "Convert to invoice", openConvert, {
          primary: true,
          disabled: proposal.status !== "won" || !canProjectBill(ctx.session),
        }),
        actionButton("sa-prop-print", "Print quote", printSelected, {
          disabled: !canProjectRead(ctx.session),
        }),
      ),
    );
    replaceChildren(
      drawerHost,
      h("h3", null, "Selected proposal"),
      muted(`ID ${String(proposal.id)} · version ${String(proposal.version)} · converted invoice ${String(proposal.convertedInvoiceId ?? "—")}`),
    );
  };

  const renderAll = (): void => {
    const counts = { draft: 0, sent: 0, won: 0, lost: 0, billed: 0 } as Record<string, number>;
    for (const proposal of proposals) counts[String(proposal.status)] = (counts[String(proposal.status)] ?? 0) + 1;
    replaceChildren(
      kpiHost,
      kpiBar("sa-prop-kpis", [
        { label: "Proposals", value: String(proposals.length), meta: "All proposals" },
        { label: "Open", value: String((counts.draft ?? 0) + (counts.sent ?? 0)), meta: "Draft + sent" },
        { label: "Won", value: String(counts.won ?? 0), meta: "Ready for conversion" },
        { label: "Billed", value: String(counts.billed ?? 0), meta: "Converted to invoices" },
      ]),
    );
    replaceChildren(
      tableHost,
      dataTable("sa-proposals-table", {
        columns: [
          { name: "proposalNumber", label: "Number" },
          { name: "title", label: "Title" },
          { name: "customerName", label: "Customer" },
          { name: "statusBadge", label: "Status" },
          { name: "totalDisplay", label: "Total", numeric: true },
          { name: "issueDate", label: "Issued" },
        ],
        rows: proposals.map((proposal) => ({
          id: String(proposal.id),
          proposalNumber: String(proposal.proposalNumber ?? ""),
          title: String(proposal.title ?? ""),
          customerName: String(customers.find((entry) => entry.id === proposal.customerId)?.name ?? proposal.customerId ?? ""),
          statusBadge: statusBadge(String(proposal.status ?? "")),
          totalDisplay: ratString(proposal.total),
          issueDate: String(proposal.issueDate ?? ""),
        })),
        selectedId,
        emptyText: "No proposals yet.",
        onRowClick: (row: Rec) => {
          selectedId = String(row.id);
          renderAll();
        },
      }),
    );
    renderSheet();
  };

  replaceChildren(
    root,
    screenHeader(
      "Projects",
      "Proposals",
      actionButton("sa-prop-new", "+ New Proposal", openNewProposal, {
        primary: true,
        disabled: !canProjectManage(ctx.session),
      }),
    ),
    kpiHost,
    section("Proposals", muted("Proposal → Won (job + reservation) → Convert to draft AR invoice with inventory COGS and commissions."), messageHost, tableHost),
    section("Selected proposal", sheetHost),
    section("Proposal context", drawerHost),
  );
  void load();
  return { element: root };
}

// ─────────────────────────────────────────────────── Project time & expenses
export function projectTeScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const kpiHost = h("div");
  const timeHost = h("div");
  const expenseHost = h("div");
  const marginHost = h("div");
  const messageHost = h("p", { class: "sa-muted", role: "status" });
  let timeEntries: Rec[] = [];
  let expenses: Rec[] = [];
  let profitability: Rec[] = [];
  let employees: Rec[] = [];
  let selected: { kind: "time" | "expense"; id: string; jobId: string } | null = null;
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const load = async (): Promise<void> => {
    try {
      const [timeData, expenseData, profitData, employeeData] = await Promise.all([
        api<{ timeEntries?: Rec[] }>("/api/projects/time"),
        api<{ expenses?: Rec[] }>("/api/projects/expenses"),
        api<Rec>("/api/projects/reports/project-profitability?format=json").catch(() => ({ rows: [] })),
        ctx.session.companyModules?.payroll
          ? api<{ employees?: Rec[] }>("/api/payroll/employees").catch(() => ({ employees: [] }))
          : Promise.resolve({ employees: [] }),
      ]);
      if (disposed) return;
      timeEntries = timeData.timeEntries ?? [];
      expenses = expenseData.expenses ?? [];
      profitability = Array.isArray(profitData.rows) ? profitData.rows : [];
      employees = employeeData.employees ?? [];
      renderAll();
      const pending = consumeFormOpen();
      if (pending === "time-entry") openNewTime();
      else if (pending === "project-expense") openNewExpense();
    } catch (error) {
      if (!disposed) replaceChildren(timeHost, muted(errText(error)));
    }
  };

  const jobIdDefault = (): string => String(profitability[0]?.jobId ?? "");
  const employeeIdDefault = (): string => String(employees[0]?.id ?? "");

  const openNewTime = (): void => {
    if (!canProjectManage(ctx.session)) {
      notify("error", "Creating T&E requires project:manage.");
      return;
    }
    void openOptionalForm(ctx, "project-time", {
      title: "New project time",
      submitLabel: "Save time entry",
      initial: {
        jobId: jobIdDefault(),
        employeeId: employeeIdDefault(),
        workDate: todayIso(),
        hours: "8",
        billable: "true",
        billRate: "125",
        description: "Project labor",
      },
      onSubmit: async (values) => {
        await api("/api/projects/time", {
          method: "POST",
          body: {
            jobId: val(values, "jobId"),
            employeeId: resolveBy(val(values, "employeeId"), employees, matchIdOrCode),
            workDate: val(values, "workDate") || todayIso(),
            hours: val(values, "hours") || "1",
            billable: toBool(val(values, "billable")),
            ...(val(values, "billRate") ? { billRate: val(values, "billRate") } : {}),
            description: val(values, "description") || "Project labor",
          },
        });
        notify("success", "Time entry saved.");
        await load();
      },
    });
  };

  const openNewExpense = (): void => {
    if (!canProjectManage(ctx.session)) {
      notify("error", "Creating T&E requires project:manage.");
      return;
    }
    void openOptionalForm(ctx, "project-expense", {
      title: "New project expense",
      submitLabel: "Save expense",
      initial: {
        jobId: jobIdDefault(),
        expenseDate: todayIso(),
        category: "material",
        employeeId: employeeIdDefault(),
        costAmount: "100",
        markupPct: "15",
        billable: "true",
        reimbursable: "true",
        description: "Project material",
      },
      onSubmit: async (values) => {
        await api("/api/projects/expenses", {
          method: "POST",
          body: {
            jobId: val(values, "jobId"),
            expenseDate: val(values, "expenseDate") || todayIso(),
            category: val(values, "category") || "material",
            ...(val(values, "employeeId")
              ? { employeeId: resolveBy(val(values, "employeeId"), employees, matchIdOrCode) }
              : {}),
            ...(val(values, "itemId") ? { itemId: val(values, "itemId") } : {}),
            ...(val(values, "locationId") ? { locationId: val(values, "locationId") } : {}),
            ...(val(values, "vendorId") ? { vendorId: val(values, "vendorId") } : {}),
            costAmount: val(values, "costAmount") || "0",
            ...(val(values, "markupPct") ? { markupPct: val(values, "markupPct") } : {}),
            billable: toBool(val(values, "billable")),
            reimbursable: toBool(val(values, "reimbursable")),
            description: val(values, "description") || "Project expense",
          },
        });
        notify("success", "Expense saved.");
        await load();
      },
    });
  };

  const billSelected = async (): Promise<void> => {
    if (!canProjectBill(ctx.session)) {
      notify("error", "Billing T&E requires project:bill.");
      return;
    }
    if (!selected) {
      notify("info", "Select a time or expense row first.");
      return;
    }
    try {
      await api("/api/projects/time/bill", {
        method: "POST",
        body: {
          jobId: selected.jobId,
          issueDate: todayIso(),
          dueDate: defaultDueDate(30),
        },
      });
      notify("success", "Selected project T&E converted to a draft invoice.");
      await load();
    } catch (error) {
      notifyError(error);
    }
  };

  const renderAll = (): void => {
    const totalHours = timeEntries.reduce((sum, entry) => sum + ratToNumber(entry.hours), 0);
    const unbilledTime = timeEntries.filter((entry) => entry.status !== "billed").length;
    const unbilledExpense = expenses.filter((entry) => entry.status !== "billed").length;
    replaceChildren(
      kpiHost,
      kpiBar("sa-te-kpis", [
        { label: "Time entries", value: String(timeEntries.length), meta: `${totalHours.toFixed(2)} hours` },
        { label: "Expenses", value: String(expenses.length), meta: "Project costs" },
        { label: "Unbilled T&E", value: String(unbilledTime + unbilledExpense), meta: "Ready for one-click bill" },
        { label: "Jobs", value: String(profitability.length), meta: "Profitability rows" },
      ]),
    );
    replaceChildren(
      timeHost,
      dataTable("sa-te-time-table", {
        columns: [
          { name: "jobId", label: "Job" },
          { name: "employeeId", label: "Employee" },
          { name: "workDate", label: "Date" },
          { name: "hours", label: "Hours", numeric: true },
          { name: "billRate", label: "Bill rate", numeric: true },
          { name: "statusBadge", label: "Status" },
          { name: "description", label: "Description" },
        ],
        rows: timeEntries.map((entry) => ({
          id: String(entry.id),
          jobId: String(entry.jobId ?? ""),
          employeeId: String(entry.employeeId ?? ""),
          workDate: String(entry.workDate ?? ""),
          hours: ratString(entry.hours),
          billRate: ratString(entry.billRate),
          statusBadge: statusBadge(String(entry.status ?? "")),
          description: String(entry.description ?? ""),
        })),
        selectedId: selected?.kind === "time" ? selected.id : null,
        emptyText: "No project time entries yet.",
        onRowClick: (row: Rec) => {
          selected = { kind: "time", id: String(row.id), jobId: String(row.jobId ?? "") };
          renderAll();
        },
      }),
    );
    replaceChildren(
      expenseHost,
      dataTable("sa-te-expense-table", {
        columns: [
          { name: "jobId", label: "Job" },
          { name: "expenseDate", label: "Date" },
          { name: "category", label: "Category" },
          { name: "cost", label: "Cost", numeric: true },
          { name: "billAmount", label: "Bill amount", numeric: true },
          { name: "statusBadge", label: "Status" },
          { name: "description", label: "Description" },
        ],
        rows: expenses.map((entry) => ({
          id: String(entry.id),
          jobId: String(entry.jobId ?? ""),
          expenseDate: String(entry.expenseDate ?? ""),
          category: String(entry.category ?? ""),
          cost: ratString(entry.cost),
          billAmount: ratString(entry.billAmount),
          statusBadge: statusBadge(String(entry.status ?? "")),
          description: String(entry.description ?? ""),
        })),
        selectedId: selected?.kind === "expense" ? selected.id : null,
        emptyText: "No project expenses yet.",
        onRowClick: (row: Rec) => {
          selected = { kind: "expense", id: String(row.id), jobId: String(row.jobId ?? "") };
          renderAll();
        },
      }),
    );
    replaceChildren(
      marginHost,
      dataTable("sa-te-margin-table", {
        columns: [
          { name: "jobCode", label: "Job" },
          { name: "jobName", label: "Name" },
          { name: "bidDisplay", label: "Bid", numeric: true },
          { name: "billedDisplay", label: "Billed", numeric: true },
          { name: "laborDisplay", label: "Labor", numeric: true },
          { name: "expenseDisplay", label: "Expense", numeric: true },
          { name: "commissionDisplay", label: "Commission", numeric: true },
          { name: "totalCostDisplay", label: "Total cost", numeric: true },
          { name: "marginDisplay", label: "Margin", numeric: true },
        ],
        rows: profitability.map((row) => ({
          id: String(row.jobId ?? row.jobCode ?? Math.random()),
          jobCode: String(row.jobCode ?? ""),
          jobName: String(row.jobName ?? ""),
          bidDisplay: String(row.bidDisplay ?? ratString(row.bidAmount)),
          billedDisplay: String(row.billedDisplay ?? ratString(row.billedAmount)),
          laborDisplay: String(row.laborDisplay ?? ratString(row.laborCost)),
          expenseDisplay: String(row.expenseDisplay ?? ratString(row.expenseCost)),
          commissionDisplay: String(row.commissionDisplay ?? ratString(row.commissionCost)),
          totalCostDisplay: String(row.totalCostDisplay ?? ratString(row.totalCost)),
          marginDisplay: String(row.marginDisplay ?? ratString(row.grossMargin)),
        })),
        emptyText: "No project profitability yet.",
      }),
    );
    messageHost.textContent = `${timeEntries.length} time entries · ${expenses.length} expenses · ${profitability.length} jobs`;
  };

  replaceChildren(
    root,
    screenHeader(
      "Projects",
      "Project Time & Expenses",
      actionButton("sa-te-new-time", "+ New Time", openNewTime, {
        primary: true,
        disabled: !canProjectManage(ctx.session),
      }),
      actionButton("sa-te-new-expense", "+ New Expense", openNewExpense, {
        disabled: !canProjectManage(ctx.session),
      }),
      actionButton("sa-te-bill-selected", "Bill selected", () => void billSelected(), {
        disabled: !canProjectBill(ctx.session),
      }),
    ),
    kpiHost,
    section("Time entries", muted("Approved and draft project labor by job and employee."), messageHost, timeHost),
    section("Expenses", muted("Material, equipment, travel and subcontractor job costs."), expenseHost),
    section("Profitability margin", muted("Bid vs billed vs labor, expense, commission and gross margin."), marginHost),
  );
  void load();
  return { element: root };
}

// ───────────────────────────────────────────────────────────── Commissions
export function commissionsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const kpiHost = h("div");
  const tableHost = h("div");
  const drawerHost = h("div", { id: "sa-comm-drawer", class: "sa-optional-detail" });
  const messageHost = h("p", { class: "sa-muted", role: "status" });
  let commissions: Rec[] = [];
  let employees: Rec[] = [];
  let selectedId: string | null = null;
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const load = async (): Promise<void> => {
    try {
      const [commissionData, employeeData] = await Promise.all([
        api<{ commissions?: Rec[] }>("/api/projects/commissions"),
        ctx.session.companyModules?.payroll
          ? api<{ employees?: Rec[] }>("/api/payroll/employees").catch(() => ({ employees: [] }))
          : Promise.resolve({ employees: [] }),
      ]);
      if (disposed) return;
      commissions = commissionData.commissions ?? [];
      employees = employeeData.employees ?? [];
      if (selectedId && !commissions.some((entry) => entry.id === selectedId)) selectedId = null;
      renderAll();
    } catch (error) {
      if (!disposed) replaceChildren(tableHost, muted(errText(error)));
    }
  };

  const openNewCommission = (): void => {
    if (!canProjectManage(ctx.session)) {
      notify("error", "Creating commissions requires project:manage.");
      return;
    }
    void openOptionalForm(ctx, "commission-manual", {
      title: "New commission",
      submitLabel: "Create commission",
      initial: {
        employeeId: String(employees[0]?.id ?? ""),
        commissionDate: todayIso(),
        commissionType: "manual",
        basisAmount: "1000",
        ratePct: "5",
      },
      onSubmit: async (values) => {
        await api("/api/projects/commissions", {
          method: "POST",
          body: {
            employeeId: resolveBy(val(values, "employeeId"), employees, matchIdOrCode),
            commissionDate: val(values, "commissionDate") || todayIso(),
            commissionType: val(values, "commissionType") || "manual",
            basisAmount: val(values, "basisAmount") || "0",
            ratePct: val(values, "ratePct") || "0",
            ...(val(values, "jobId") ? { jobId: val(values, "jobId") } : {}),
            ...(val(values, "memo") ? { memo: val(values, "memo") } : {}),
          },
        });
        notify("success", "Commission accrued.");
        await load();
      },
    });
  };

  const approveBulk = async (): Promise<void> => {
    if (!canCommissionApprove(ctx.session)) {
      notify("error", "Approving commissions requires commission:approve.");
      return;
    }
    const ids = selectedId
      ? [selectedId]
      : commissions.filter((entry) => entry.status === "accrued").map((entry) => String(entry.id));
    if (ids.length === 0) {
      notify("info", "No accrued commissions to approve.");
      return;
    }
    try {
      await api("/api/projects/commissions/approve-bulk", {
        method: "POST",
        body: { ids },
      });
      notify("success", `Approved ${ids.length} commission(s).`);
      await load();
    } catch (error) {
      notifyError(error);
    }
  };

  const renderAll = (): void => {
    const accrued = commissions.filter((entry) => entry.status === "accrued").length;
    const approved = commissions.filter((entry) => entry.status === "approved").length;
    const paid = commissions.filter((entry) => entry.status === "paid").length;
    replaceChildren(
      kpiHost,
      kpiBar("sa-comm-kpis", [
        { label: "Commissions", value: String(commissions.length), meta: "All statuses" },
        { label: "Accrued", value: String(accrued), meta: "Pending approval" },
        { label: "Approved", value: String(approved), meta: "Payroll ready" },
        { label: "Paid", value: String(paid), meta: "Paid through payroll" },
      ]),
    );
    replaceChildren(
      tableHost,
      dataTable("sa-comm-table", {
        columns: [
          { name: "employeeName", label: "Employee" },
          { name: "commissionType", label: "Type" },
          { name: "commissionDate", label: "Date" },
          { name: "basisDisplay", label: "Basis", numeric: true },
          { name: "rateBps", label: "Rate bps", numeric: true },
          { name: "amountDisplay", label: "Amount", numeric: true },
          { name: "statusBadge", label: "Status" },
        ],
        rows: commissions.map((entry) => ({
          id: String(entry.id),
          employeeName: String(employees.find((employee) => employee.id === entry.employeeId)?.fullName ?? entry.employeeId ?? ""),
          commissionType: String(entry.commissionType ?? ""),
          commissionDate: String(entry.commissionDate ?? ""),
          basisDisplay: ratString(entry.basis),
          rateBps: String(entry.rateBps ?? ""),
          amountDisplay: ratString(entry.amount),
          statusBadge: statusBadge(String(entry.status ?? "")),
        })),
        selectedId,
        emptyText: "No sales commissions yet.",
        onRowClick: (row: Rec) => {
          selectedId = String(row.id);
          renderAll();
        },
      }),
    );
    const commission = commissions.find((entry) => entry.id === selectedId) ?? null;
    if (!commission) {
      replaceChildren(drawerHost, muted("Select a commission row to inspect its payout links."));
    } else {
      replaceChildren(
        drawerHost,
        h("h3", null, `Commission ${String(commission.id)}`),
        muted(
          `Type ${String(commission.commissionType)} · status ${String(commission.status)} · amount ${ratString(commission.amount)} · ` +
            `proposal ${String(commission.proposalId ?? "—")} · invoice ${String(commission.invoiceId ?? "—")} · payroll run ${String(commission.payrollRunId ?? "—")}`,
        ),
      );
    }
    messageHost.textContent = `${commissions.length} commissions · ${accrued} accrued · ${approved} approved`;
  };

  replaceChildren(
    root,
    screenHeader(
      "Projects",
      "Sales Commissions",
      actionButton("sa-comm-new", "+ New Commission", openNewCommission, {
        primary: true,
        disabled: !canProjectManage(ctx.session),
      }),
      actionButton("sa-comm-approve-bulk", "Approve commissions", () => void approveBulk(), {
        disabled: !canCommissionApprove(ctx.session),
      }),
    ),
    kpiHost,
    section("Commissions", muted("Equipment, service, retail and manual commissions with accrued/approved/paid linkage."), messageHost, tableHost),
    section("Selected commission", drawerHost),
  );
  void load();
  if (!canCommissionRead(ctx.session)) {
    replaceChildren(tableHost, muted("Commission read access requires commission:read."));
  }
  return { element: root };
}

// ─────────────────────────────────────────────────────────── Payroll runs
export function payrollRunsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const kpiHost = h("div");
  const filterHost = h("div", { class: "sure-query-bar sa-optional-filter" });
  const runsHost = h("div");
  const sheetHost = h("div", { id: "sa-payroll-sheet", class: "sa-optional-detail" });
  const drawerHost = h("div", { id: "sa-pay-run-drawer", class: "sa-optional-detail" });
  const gridHost = h("div", { id: "sa-pay-sheet-grid" });
  const banner = h(
    "p",
    { id: "sa-pay-preview-banner", class: "sa-banner sa-banner--warning", role: "note" },
    "PREVIEW — Controlled 2026 Federal & Louisiana payroll engine (2026-us-la-v1). Not for official filing or live ACH.",
  );
  let runs: Rec[] = [];
  let schedules: Rec[] = [];
  let locations: Rec[] = [];
  let employees: Rec[] = [];
  let selectedId: string | null = null;
  let locationFilter = "";
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const load = async (): Promise<void> => {
    try {
      const [runsData, schedulesData, locationsData, employeesData] = await Promise.all([
        api<{ runs?: Rec[] }>("/api/payroll/runs"),
        api<{ schedules?: Rec[] }>("/api/payroll/schedules"),
        api<{ locations?: Rec[] }>("/api/payroll/locations"),
        api<{ employees?: Rec[] }>("/api/payroll/employees").catch(() => ({ employees: [] })),
      ]);
      if (disposed) return;
      runs = runsData.runs ?? [];
      schedules = schedulesData.schedules ?? [];
      locations = locationsData.locations ?? [];
      employees = employeesData.employees ?? [];
      if (selectedId && !runs.some((entry) => entry.id === selectedId)) selectedId = null;
      if (!selectedId && runs.length > 0) selectedId = String(runs[0]!.id);
      renderFilter();
      renderAll();
      if (consumeFormOpen("payroll-run")) openNewRun();
    } catch (error) {
      if (!disposed) replaceChildren(runsHost, muted(errText(error)));
    }
  };

  const selectedRun = (): Rec | null => runs.find((entry) => entry.id === selectedId) ?? null;

  const visibleRuns = (): Rec[] => {
    if (!locationFilter) return runs;
    return runs.filter((run) => {
      const lines = Array.isArray(run.lines) ? run.lines : [];
      return lines.some((line: Rec) => String(line.locationId) === locationFilter);
    });
  };

  const renderFilter = (): void => {
    const select = h("select", {
      id: "sa-pay-location-filter",
      class: "sure-form__input",
      "aria-label": "Filter payroll runs by location",
      onchange: (event: Event) => {
        locationFilter = (event.target as HTMLSelectElement).value;
        renderAll();
      },
    }) as HTMLSelectElement;
    select.appendChild(h("option", { value: "" }, "All locations"));
    for (const location of locations) {
      const option = h("option", { value: String(location.id) }, `${String(location.code)} · ${String(location.name)}`) as HTMLOptionElement;
      if (String(location.id) === locationFilter) option.selected = true;
      select.appendChild(option);
    }
    replaceChildren(filterHost, h("label", { class: "sa-field", for: "sa-pay-location-filter" }, h("span", { class: "sure-form__label" }, "Location filter"), select));
  };

  const refresh = async (): Promise<void> => {
    try {
      await load();
    } catch (error) {
      notifyError(error);
    }
  };

  const openNewRun = (): void => {
    if (!canPayrollPrepare(ctx.session)) {
      notify("error", "Creating payroll runs requires payroll:prepare.");
      return;
    }
    const scheduleId = String(schedules[0]?.id ?? "");
    const lines = employees
      .filter((employee) => employee.status === "active")
      .map((employee) => ({
        employeeId: employee.id,
        regularHours: employee.payType === "salary" ? "1" : "40",
        otHours: "0",
      }));
    void openOptionalForm(ctx, "payroll-run-new", {
      title: "New payroll run",
      submitLabel: "Create draft run",
      initial: {
        scheduleId,
        periodStart: todayIso(),
        periodEnd: defaultDueDate(6),
        payDate: defaultDueDate(12),
      },
      onSubmit: async (values) => {
        const data = await api<{ run?: Rec }>("/api/payroll/runs", {
          method: "POST",
          body: {
            scheduleId: resolveBy(val(values, "scheduleId"), schedules, matchIdOrCode),
            periodStart: val(values, "periodStart") || todayIso(),
            periodEnd: val(values, "periodEnd") || defaultDueDate(6),
            payDate: val(values, "payDate") || defaultDueDate(12),
            ...(val(values, "memo") ? { memo: val(values, "memo") } : {}),
            lines,
          },
        });
        notify("success", `Draft run ${String(data.run?.runNumber ?? "created")} ready.`);
        selectedId = data.run?.id ? String(data.run.id) : selectedId;
        await refresh();
      },
    });
  };

  const runAction = async (action: "calculate" | "approve" | "post" | "reverse"): Promise<void> => {
    const run = selectedRun();
    if (!run) {
      notify("info", "Select a payroll run first.");
      return;
    }
    if (action === "calculate" && !canPayrollPrepare(ctx.session)) {
      notify("error", "Calculating requires payroll:prepare.");
      return;
    }
    if ((action === "approve" || action === "reverse") && !canPayrollApprove(ctx.session)) {
      notify("error", "Approval/reversal requires payroll:approve.");
      return;
    }
    if (action === "post" && !canPayrollPost(ctx.session)) {
      notify("error", "Posting requires payroll:post.");
      return;
    }
    const paymentStatus = String(run.paymentStatus ?? run.payment_status ?? "not_generated");
    const postExportReversal = action === "reverse" && ["exported", "submitted", "settled"].includes(paymentStatus);
    if (action === "reverse") {
      const confirmed = await openConfirmDialog({
        title: `Reverse payroll run ${String(run.runNumber)}?`,
        detail: postExportReversal
          ? "NACHA has already been exported for this run. Reversing posts a balanced reversing GL entry and preserves the original run and payment status. Linked paid commissions will enter recovery_pending."
          : "Reversing posts a balanced reversing GL entry and preserves the original run and payment status. Paid commissions may enter recovery_pending.",
        confirmLabel: postExportReversal ? "Confirm post-export reversal" : "Reverse run",
        danger: true,
      });
      if (!confirmed) return;
    }
    try {
      await api(`/api/payroll/runs/${encodeURIComponent(String(run.id))}/${action}`, {
        method: "POST",
        body: postExportReversal ? { confirmPostExportReversal: true } : {},
      });
      notify("success", `Payroll run ${action} completed.`);
      await refresh();
    } catch (error) {
      notifyError(error);
    }
  };

  const pullProjects = async (): Promise<void> => {
    const run = selectedRun();
    if (!run) {
      notify("info", "Select a payroll run first.");
      return;
    }
    if (!ctx.session.companyModules?.projects) {
      notify("info", "Projects module is not enabled for this company.");
      return;
    }
    try {
      const result = await api<{ pulledCount?: number }>(`/api/payroll/runs/${encodeURIComponent(String(run.id))}/pull-projects`, {
        method: "POST",
        body: {},
      });
      notify("success", `Pulled ${String(result.pulledCount ?? 0)} approved commission(s) / T&E rows.`);
      await refresh();
    } catch (error) {
      notifyError(error);
    }
  };

  const downloadNacha = async (): Promise<void> => {
    const run = selectedRun();
    if (!run) {
      notify("info", "Select a payroll run first.");
      return;
    }
    try {
      const response = await rawDownload(`/api/payroll/runs/${encodeURIComponent(String(run.id))}/nacha`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = h("a", { href: url, download: `payroll-nacha-${String(run.runNumber ?? run.id)}.ach` });
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify("success", `NACHA preview downloaded (${blob.size} bytes).`);
      await refresh();
    } catch (error) {
      notifyError(error);
    }
  };

  const openRegister = (): void => {
    const run = selectedRun();
    if (!run) return;
    const params = new URLSearchParams({ format: "html" });
    if (ctx.session.activeCompanyId) params.set("companyId", ctx.session.activeCompanyId);
    if (ctx.session.activeBookId) params.set("bookId", ctx.session.activeBookId);
    window.open(`/api/payroll/runs/${encodeURIComponent(String(run.id))}/register?${params.toString()}`, "_blank", "noopener");
  };

  const openStub = (): void => {
    const run = selectedRun();
    if (!run) return;
    const lines = Array.isArray(run.lines) ? run.lines : [];
    const employeeId = String(lines[0]?.employeeId ?? employees[0]?.id ?? "");
    if (!employeeId) {
      notify("info", "No employee line is available for a pay stub.");
      return;
    }
    const params = new URLSearchParams({ format: "html" });
    if (ctx.session.activeCompanyId) params.set("companyId", ctx.session.activeCompanyId);
    if (ctx.session.activeBookId) params.set("bookId", ctx.session.activeBookId);
    window.open(
      `/api/payroll/runs/${encodeURIComponent(String(run.id))}/stubs/${encodeURIComponent(employeeId)}?${params.toString()}`,
      "_blank",
      "noopener",
    );
  };

  const renderSelected = (): void => {
    const run = selectedRun();
    if (!run) {
      replaceChildren(
        sheetHost,
        muted("Select a payroll run to review statuses, calculate, approve, post, reverse, export NACHA, or pull project commissions."),
        h(
          "div",
          { class: "sa-form__actions" },
          actionButton("sa-pay-pull-projects", "Pull projects", () => void pullProjects(), { disabled: true }),
          actionButton("sa-pay-calculate", "Calculate", () => void runAction("calculate"), { disabled: true }),
          actionButton("sa-pay-approve", "Approve", () => void runAction("approve"), { disabled: true }),
          actionButton("sa-pay-post", "Post", () => void runAction("post"), { disabled: true }),
          actionButton("sa-pay-reverse", "Reverse", () => void runAction("reverse"), { disabled: true }),
          actionButton("sa-pay-nacha-download", "Download NACHA", () => void downloadNacha(), { disabled: true }),
          actionButton("sa-pay-register-open", "Open register", openRegister, { disabled: true }),
          actionButton("sa-pay-stub-open", "Open pay stub", openStub, { disabled: true }),
        ),
      );
      replaceChildren(gridHost, muted("No run selected."));
      replaceChildren(drawerHost, muted("No payroll run selected."));
      return;
    }
    const accounting = String(run.accountingStatus ?? run.accounting_status ?? "draft");
    const payment = String(run.paymentStatus ?? run.payment_status ?? "not_generated");
    const lines = Array.isArray(run.lines) ? run.lines : [];
    replaceChildren(
      sheetHost,
      h("h3", null, `${String(run.runNumber ?? run.id)} · ${String(run.periodStart ?? "")} → ${String(run.periodEnd ?? "")}`),
      h(
        "p",
        { class: "sa-optional-status-pair" },
        "Accounting: ",
        statusBadge(accounting),
        " · Payment: ",
        statusBadge(payment),
        ` · Pay date ${String(run.payDate ?? "")} · employees ${String(run.employeeCount ?? lines.length)}`,
      ),
      h(
        "div",
        { class: "sa-form__actions" },
        actionButton("sa-pay-pull-projects", "Pull projects", () => void pullProjects(), {
          disabled: !ctx.session.companyModules?.projects || !(canPayrollPrepare(ctx.session) || canPayrollApprove(ctx.session) || canPayrollPost(ctx.session)),
        }),
        actionButton("sa-pay-calculate", "Calculate", () => void runAction("calculate"), {
          disabled: accounting !== "draft" && accounting !== "calculated" || !canPayrollPrepare(ctx.session),
        }),
        actionButton("sa-pay-approve", "Approve", () => void runAction("approve"), {
          disabled: accounting !== "calculated" || !canPayrollApprove(ctx.session),
        }),
        actionButton("sa-pay-post", "Post", () => void runAction("post"), {
          primary: true,
          disabled: accounting !== "approved" || !canPayrollPost(ctx.session),
        }),
        actionButton("sa-pay-reverse", "Reverse", () => void runAction("reverse"), {
          disabled: accounting !== "posted" || !canPayrollApprove(ctx.session),
        }),
        actionButton("sa-pay-nacha-download", "Download NACHA", () => void downloadNacha(), {
          disabled: !canPayrollExport(ctx.session),
        }),
        actionButton("sa-pay-register-open", "Open register", openRegister),
        actionButton("sa-pay-stub-open", "Open pay stub", openStub),
      ),
    );
    replaceChildren(
      gridHost,
      dataTable("sa-pay-grid-table", {
        columns: [
          { name: "employee", label: "Employee" },
          { name: "regularHours", label: "Reg hrs", numeric: true },
          { name: "otHours", label: "OT hrs", numeric: true },
          { name: "cashTips", label: "Cash tips", numeric: true },
          { name: "gross", label: "Gross", numeric: true },
          { name: "eeTax", label: "EE tax", numeric: true },
          { name: "net", label: "Net", numeric: true },
        ],
        rows: lines.map((line: Rec) => ({
          id: String(line.id ?? line.employeeId),
          employee: String(employees.find((employee) => employee.id === line.employeeId)?.fullName ?? line.employeeId ?? ""),
          regularHours: ratString(line.regularHours),
          otHours: ratString(line.otHours),
          cashTips: ratString(line.cashTips),
          gross: ratString(line.gross),
          eeTax: ratString(line.eeTax),
          net: ratString(line.net),
        })),
        emptyText: "This run has no employee lines yet.",
      }),
    );
    replaceChildren(
      drawerHost,
      h("h3", null, "Selected run"),
      muted(
        `Tax rule ${String(run.taxRuleVersion ?? run.tax_rule_version ?? "2026-us-la-v1")} · gross ${ratString(run.gross)} · net ${ratString(run.net)} · ` +
          `GL ${String(run.glTxId ?? "—")} · posted ${String(run.postedAt ?? "—")}`,
      ),
    );
  };

  const renderAll = (): void => {
    const visible = visibleRuns();
    if (selectedId && !visible.some((entry) => entry.id === selectedId)) selectedId = visible[0]?.id ? String(visible[0]!.id) : null;
    const posted = runs.filter((run) => String(run.accountingStatus ?? run.accounting_status) === "posted").length;
    const draft = runs.filter((run) => String(run.accountingStatus ?? run.accounting_status) === "draft").length;
    replaceChildren(
      kpiHost,
      kpiBar("sa-pay-kpis", [
        { label: "Runs", value: String(visible.length), meta: "Filtered view" },
        { label: "Posted", value: String(posted), meta: "All accounting posted" },
        { label: "Draft", value: String(draft), meta: "Awaiting calculation" },
        { label: "Employees", value: String(employees.length), meta: "Active master" },
      ]),
    );
    replaceChildren(
      runsHost,
      dataTable("sa-pay-runs-table", {
        columns: [
          { name: "runNumber", label: "Run" },
          { name: "periodStart", label: "Period start" },
          { name: "periodEnd", label: "Period end" },
          { name: "payDate", label: "Pay date" },
          { name: "accountingBadge", label: "Accounting" },
          { name: "paymentBadge", label: "Payment" },
          { name: "employeeCount", label: "Employees", numeric: true },
          { name: "grossDisplay", label: "Gross", numeric: true },
          { name: "netDisplay", label: "Net", numeric: true },
        ],
        rows: visible.map((run) => ({
          id: String(run.id),
          runNumber: String(run.runNumber ?? run.id),
          periodStart: String(run.periodStart ?? ""),
          periodEnd: String(run.periodEnd ?? ""),
          payDate: String(run.payDate ?? ""),
          accountingBadge: statusBadge(String(run.accountingStatus ?? run.accounting_status ?? "draft")),
          paymentBadge: statusBadge(String(run.paymentStatus ?? run.payment_status ?? "not_generated")),
          employeeCount: String(run.employeeCount ?? (Array.isArray(run.lines) ? run.lines.length : 0)),
          grossDisplay: ratString(run.gross),
          netDisplay: ratString(run.net),
        })),
        selectedId,
        emptyText: "No payroll runs yet.",
        onRowClick: (row: Rec) => {
          selectedId = String(row.id);
          renderAll();
        },
      }),
    );
    renderSelected();
  };

  replaceChildren(
    root,
    screenHeader(
      "Payroll",
      "Payroll Runs",
      actionButton("sa-pay-new-run", "+ New Run", openNewRun, {
        primary: true,
        disabled: !canPayrollPrepare(ctx.session),
      }),
    ),
    banner,
    kpiHost,
    section(
      "Payroll runs",
      muted("Separate accounting_status and payment_status lifecycles; SoD approval/posting, preview NACHA and project commission pull."),
      filterHost,
      runsHost,
    ),
    section("Selected run", sheetHost),
    section("Run lines", gridHost),
    section("Run context", drawerHost),
  );
  void load();
  if (!canPayrollRead(ctx.session)) {
    replaceChildren(runsHost, muted("Payroll read access requires payroll:read."));
  }
  return { element: root };
}

// ──────────────────────────────────────────────────── Payroll employees
export function payrollEmployeesScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const tableHost = h("div");
  const drawerHost = h("div", { id: "sa-emp-drawer", class: "sa-optional-detail" });
  let employees: Rec[] = [];
  let locations: Rec[] = [];
  let plans: Rec[] = [];
  let selectedId: string | null = null;
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const load = async (): Promise<void> => {
    try {
      const [empData, locData, planData] = await Promise.all([
        api<{ employees?: Rec[] }>("/api/payroll/employees"),
        api<{ locations?: Rec[] }>("/api/payroll/locations"),
        api<{ plans?: Rec[] }>("/api/payroll/deduction-plans"),
      ]);
      if (disposed) return;
      employees = empData.employees ?? [];
      locations = locData.locations ?? [];
      plans = planData.plans ?? [];
      if (selectedId && !employees.some((entry) => entry.id === selectedId)) selectedId = null;
      renderAll();
      if (consumeFormOpen("employee")) openNewEmployee();
    } catch (error) {
      if (!disposed) replaceChildren(tableHost, muted(errText(error)));
    }
  };

  const openNewEmployee = (): void => {
    if (!canPayrollPrepare(ctx.session)) {
      notify("error", "Creating employees requires payroll:prepare.");
      return;
    }
    void openOptionalForm(ctx, "payroll-employee", {
      title: "New payroll employee",
      submitLabel: "Create employee",
      initial: {
        locationId: String(locations[0]?.id ?? ""),
        hireDate: todayIso(),
        workState: "LA",
        payType: "hourly",
        flsaExempt: "false",
        rate: "20",
        filingStatus: "single",
        w4Step2Higher: "false",
        w4Step3Dependents: "0",
        w4Step4aOtherIncome: "0",
        w4Step4bDeductions: "0",
        extraWithholding: "0",
        laFilingStatus: "single",
        paymentMethod: "check",
        bankAccountType: "checking",
      },
      onSubmit: async (values) => {
        const body: Rec = {
          empNo: val(values, "empNo"),
          fullName: val(values, "fullName"),
          ...(val(values, "email") ? { email: val(values, "email") } : {}),
          roleTitle: val(values, "roleTitle"),
          locationId: resolveBy(val(values, "locationId"), locations, matchIdOrCode),
          hireDate: val(values, "hireDate") || todayIso(),
          workState: selectedLabel(val(values, "workState"), "LA"),
          payType: val(values, "payType") || "hourly",
          flsaExempt: toBool(val(values, "flsaExempt")),
          rate: val(values, "rate") || "0",
          filingStatus: val(values, "filingStatus") || "single",
          w4Step2Higher: toBool(val(values, "w4Step2Higher")),
          w4Step3Dependents: selectedLabel(val(values, "w4Step3Dependents"), "0"),
          w4Step4aOtherIncome: selectedLabel(val(values, "w4Step4aOtherIncome"), "0"),
          w4Step4bDeductions: selectedLabel(val(values, "w4Step4bDeductions"), "0"),
          extraWithholding: selectedLabel(val(values, "extraWithholding"), "0"),
          laFilingStatus: val(values, "laFilingStatus") || "single",
          paymentMethod: val(values, "paymentMethod") || "check",
          bankAccountType: val(values, "bankAccountType") || "checking",
        };
        if (val(values, "commissionPlanPct")) body.commissionPlanPct = val(values, "commissionPlanPct");
        if (val(values, "ssn")) body.ssn = val(values, "ssn");
        if (val(values, "bankRouting")) body.bankRouting = val(values, "bankRouting");
        if (val(values, "bankAccount")) body.bankAccount = val(values, "bankAccount");
        await api("/api/payroll/employees", { method: "POST", body });
        notify("success", "Payroll employee created.");
        await load();
      },
    });
  };

  const openAddDeduction = (): void => {
    const employee = employees.find((entry) => entry.id === selectedId);
    if (!employee) {
      notify("info", "Select an employee first.");
      return;
    }
    if (!canPayrollPrepare(ctx.session)) {
      notify("error", "Adding deductions requires payroll:prepare.");
      return;
    }
    void openOptionalForm(ctx, "payroll-emp-deduction", {
      title: `Add deduction for ${String(employee.fullName ?? employee.id)}`,
      submitLabel: "Enroll deduction",
      initial: { planId: String(plans[0]?.id ?? ""), mode: "percent", value: "5", active: "true" },
      onSubmit: async (values) => {
        await api(`/api/payroll/employees/${encodeURIComponent(String(employee.id))}/deductions`, {
          method: "POST",
          body: {
            planId: resolveBy(val(values, "planId"), plans, matchIdOrCode),
            mode: val(values, "mode") || "percent",
            value: val(values, "value") || "0",
            active: toBool(val(values, "active")),
          },
        });
        notify("success", "Employee deduction enrolled.");
        await load();
      },
    });
  };

  const renderAll = (): void => {
    replaceChildren(
      tableHost,
      dataTable("sa-emp-table", {
        columns: [
          { name: "empNo", label: "Emp #" },
          { name: "fullName", label: "Name" },
          { name: "roleTitle", label: "Role" },
          { name: "locationId", label: "Location" },
          { name: "payType", label: "Pay type" },
          { name: "rate", label: "Rate", numeric: true },
          { name: "statusBadge", label: "Status" },
        ],
        rows: employees.map((employee) => ({
          id: String(employee.id),
          empNo: String(employee.empNo ?? ""),
          fullName: String(employee.fullName ?? ""),
          roleTitle: String(employee.roleTitle ?? ""),
          locationId: String(employee.locationId ?? ""),
          payType: String(employee.payType ?? ""),
          rate: ratString(employee.rate),
          statusBadge: statusBadge(String(employee.status ?? "")),
        })),
        selectedId,
        emptyText: "No payroll employees yet.",
        onRowClick: (row: Rec) => {
          selectedId = String(row.id);
          renderAll();
        },
      }),
    );
    const employee = employees.find((entry) => entry.id === selectedId) ?? null;
    if (!employee) {
      replaceChildren(
        drawerHost,
        h("h3", null, "Employee detail"),
        muted("Select an employee row to inspect W-4/LA-4 fields and enroll deductions."),
        h(
          "div",
          { class: "sa-form__actions" },
          actionButton("sa-emp-add-deduction", "Add deduction", openAddDeduction, { disabled: true }),
        ),
      );
    } else {
      replaceChildren(
        drawerHost,
        h("h3", null, `${String(employee.fullName)} · ${String(employee.empNo)}`),
        muted(
          `${String(employee.roleTitle)} · ${String(employee.payType)} · rate ${ratString(employee.rate)} · filing ${String(employee.filingStatus)} · LA ${String(employee.laFilingStatus)} · ` +
            `commission ${String(employee.commissionPlanBps ?? 0)} bps · version ${String(employee.version)}`,
        ),
        h(
          "div",
          { class: "sa-form__actions" },
          actionButton("sa-emp-add-deduction", "Add deduction", openAddDeduction, {
            primary: true,
            disabled: !canPayrollPrepare(ctx.session),
          }),
        ),
      );
    }
  };

  replaceChildren(
    root,
    screenHeader(
      "Payroll",
      "Payroll Employees",
      actionButton("sa-emp-new", "+ New Employee", openNewEmployee, {
        primary: true,
        disabled: !canPayrollPrepare(ctx.session),
      }),
    ),
    section("Employees", muted("W-2 employee master with 2020+ W-4/LA-4 fields and encrypted PII write path."), tableHost),
    section("Selected employee", drawerHost),
  );
  void load();
  return { element: root };
}

// ────────────────────────────────────────────────────── Payroll settings
export function payrollSettingsScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const schedulesHost = h("div");
  const plansHost = h("div");
  const taxPreviewHost = h("div", { id: "sa-pay-tax-preview", class: "sa-optional-detail" });
  let schedules: Rec[] = [];
  let plans: Rec[] = [];
  let accounts: Rec[] = [];
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const load = async (): Promise<void> => {
    try {
      const [scheduleData, planData, accountData] = await Promise.all([
        api<{ schedules?: Rec[] }>("/api/payroll/schedules"),
        api<{ plans?: Rec[] }>("/api/payroll/deduction-plans"),
        api<{ accounts?: Rec[] }>("/api/accounts?includeArchived=true"),
      ]);
      if (disposed) return;
      schedules = scheduleData.schedules ?? [];
      plans = planData.plans ?? [];
      accounts = accountData.accounts ?? [];
      renderAll();
      try {
        const preview = await api<Rec>("/api/reports/payroll-tax-summary?format=json&taxYear=2026");
        if (disposed) return;
        replaceChildren(
          taxPreviewHost,
          h("h3", null, "Payroll tax preview"),
          muted("PREVIEW WORKSHEET — NOT FOR OFFICIAL FILING"),
          dataTable("sa-pay-tax-preview-table", {
            columns: [
              { name: "form", label: "Form" },
              { name: "line", label: "Line" },
              { name: "amountDisplay", label: "Amount", numeric: true },
            ],
            rows: (Array.isArray(preview.rows) ? preview.rows : []).slice(0, 12).map((row: Rec, index: number) => ({
              id: `${String(row.form ?? "")}-${index}`,
              form: String(row.form ?? ""),
              line: String(row.line ?? row.item ?? row.label ?? ""),
              amountDisplay: String(row.amountDisplay ?? ratString(row.amount)),
            })),
            emptyText: "No payroll tax summary rows are available yet.",
          }),
        );
      } catch {
        if (!disposed) {
          replaceChildren(taxPreviewHost, muted("Payroll tax preview will populate after posted payroll runs."));
        }
      }
    } catch (error) {
      if (!disposed) replaceChildren(schedulesHost, muted(errText(error)));
    }
  };

  const accountId = (code: string, type: string): string =>
    String(
      accounts.find((account) => String(account.code) === code)?.id ??
        accounts.find((account) => account.accountType === type && !account.placeholder)?.id ??
        "",
    );

  const openNewSchedule = (): void => {
    if (!canPayrollPrepare(ctx.session)) {
      notify("error", "Creating schedules requires payroll:prepare.");
      return;
    }
    void openOptionalForm(ctx, "payroll-schedule", {
      title: "New payroll schedule",
      submitLabel: "Create schedule",
      initial: {
        frequency: "weekly",
        sutaRatePct: "2.4",
        sutaEffectiveDate: "2026-01-01",
        wagesExpenseAccountId: accountId("5500", "EXPENSE") || accountId("5200", "EXPENSE"),
        employerTaxExpenseAccountId: accountId("5510", "EXPENSE") || accountId("5700", "EXPENSE"),
        benefitsExpenseAccountId: accountId("5520", "EXPENSE") || accountId("5300", "EXPENSE"),
        taxLiabilityAccountId: accountId("2200", "LIABILITY") || accountId("2100", "LIABILITY"),
        deductionsLiabilityAccountId: accountId("2210", "LIABILITY") || accountId("2200", "LIABILITY"),
        payrollClearingAccountId: accountId("2220", "LIABILITY") || accountId("2200", "LIABILITY"),
        cashAccountId: accountId("1010", "BANK"),
      },
      onSubmit: async (values) => {
        await api("/api/payroll/schedules", {
          method: "POST",
          body: {
            name: val(values, "name"),
            frequency: val(values, "frequency") || "weekly",
            sutaRatePct: val(values, "sutaRatePct") || "0",
            sutaEffectiveDate: val(values, "sutaEffectiveDate") || "2026-01-01",
            wagesExpenseAccountId: resolveBy(val(values, "wagesExpenseAccountId"), accounts, matchIdOrCode),
            employerTaxExpenseAccountId: resolveBy(val(values, "employerTaxExpenseAccountId"), accounts, matchIdOrCode),
            benefitsExpenseAccountId: resolveBy(val(values, "benefitsExpenseAccountId"), accounts, matchIdOrCode),
            taxLiabilityAccountId: resolveBy(val(values, "taxLiabilityAccountId"), accounts, matchIdOrCode),
            deductionsLiabilityAccountId: resolveBy(val(values, "deductionsLiabilityAccountId"), accounts, matchIdOrCode),
            payrollClearingAccountId: resolveBy(val(values, "payrollClearingAccountId"), accounts, matchIdOrCode),
            cashAccountId: resolveBy(val(values, "cashAccountId"), accounts, matchIdOrCode),
          },
        });
        notify("success", "Payroll schedule created.");
        await load();
      },
    });
  };

  const openNewPlan = (): void => {
    if (!canPayrollPrepare(ctx.session)) {
      notify("error", "Creating deduction plans requires payroll:prepare.");
      return;
    }
    void openOptionalForm(ctx, "payroll-plan", {
      title: "New deduction plan",
      submitLabel: "Create plan",
      initial: {
        category: "401k_trad",
        priorityOrder: "10",
        exemptFit: "true",
        exemptFica: "true",
        exemptLa: "true",
        liabilityAccountId: accountId("2210", "LIABILITY") || accountId("2200", "LIABILITY"),
        expenseAccountId: accountId("5520", "EXPENSE") || accountId("5500", "EXPENSE"),
      },
      onSubmit: async (values) => {
        await api("/api/payroll/deduction-plans", {
          method: "POST",
          body: {
            code: val(values, "code"),
            name: val(values, "name"),
            category: val(values, "category") || "other",
            priorityOrder: Number(val(values, "priorityOrder") || "10"),
            exemptFit: toBool(val(values, "exemptFit")),
            exemptFica: toBool(val(values, "exemptFica")),
            exemptLa: toBool(val(values, "exemptLa")),
            ...(val(values, "employerMatchPct") ? { employerMatchPct: val(values, "employerMatchPct") } : {}),
            ...(val(values, "employerMatchCapPct") ? { employerMatchCapPct: val(values, "employerMatchCapPct") } : {}),
            ...(val(values, "annualLimit") ? { annualLimit: val(values, "annualLimit") } : {}),
            liabilityAccountId: resolveBy(val(values, "liabilityAccountId"), accounts, matchIdOrCode),
            ...(val(values, "expenseAccountId")
              ? { expenseAccountId: resolveBy(val(values, "expenseAccountId"), accounts, matchIdOrCode) }
              : {}),
          },
        });
        notify("success", "Deduction plan created.");
        await load();
      },
    });
  };

  const renderAll = (): void => {
    replaceChildren(
      schedulesHost,
      dataTable("sa-pay-schedules-table", {
        columns: [
          { name: "name", label: "Schedule" },
          { name: "frequency", label: "Frequency" },
          { name: "periodsPerYear", label: "Periods", numeric: true },
          { name: "sutaRateBps", label: "SUTA bps", numeric: true },
          { name: "sutaEffectiveDate", label: "SUTA effective" },
          { name: "active", label: "Active" },
        ],
        rows: schedules.map((schedule) => ({
          id: String(schedule.id),
          name: String(schedule.name ?? ""),
          frequency: String(schedule.frequency ?? ""),
          periodsPerYear: String(schedule.periodsPerYear ?? ""),
          sutaRateBps: String(schedule.sutaRateBps ?? ""),
          sutaEffectiveDate: String(schedule.sutaEffectiveDate ?? ""),
          active: schedule.active ? "yes" : "no",
        })),
        emptyText: "No payroll schedules yet.",
      }),
    );
    replaceChildren(
      plansHost,
      dataTable("sa-pay-plans-table", {
        columns: [
          { name: "code", label: "Code" },
          { name: "name", label: "Plan" },
          { name: "category", label: "Category" },
          { name: "priorityOrder", label: "Priority", numeric: true },
          { name: "employerMatchBps", label: "Match bps", numeric: true },
          { name: "active", label: "Active" },
        ],
        rows: plans.map((plan) => ({
          id: String(plan.id),
          code: String(plan.code ?? ""),
          name: String(plan.name ?? ""),
          category: String(plan.category ?? ""),
          priorityOrder: String(plan.priorityOrder ?? ""),
          employerMatchBps: String(plan.employerMatchBps ?? "0"),
          active: plan.active ? "yes" : "no",
        })),
        emptyText: "No deduction plans yet.",
      }),
    );
  };

  replaceChildren(
    root,
    screenHeader(
      "Payroll",
      "Payroll Settings",
      actionButton("sa-pay-new-schedule", "+ New Schedule", openNewSchedule, {
        primary: true,
        disabled: !canPayrollPrepare(ctx.session),
      }),
      actionButton("sa-pay-new-plan", "+ New Deduction Plan", openNewPlan, {
        disabled: !canPayrollPrepare(ctx.session),
      }),
    ),
    section("Payroll schedules", muted("Frequency, Louisiana SUTA rate/effective date and GL account mapping."), schedulesHost),
    section("Deduction plans", muted("Pre-tax/post-tax benefit and garnishment priority plans."), plansHost),
    section("Tax preview", taxPreviewHost),
  );
  void load();
  return { element: root };
}

// ─────────────────────────────────────────────────── Self-employed tax
export function selfEmployedTaxScreen(ctx: ScreenContext): ScreenHandle {
  const root = h("div", { class: "sa-screen" });
  const queryHost = h("div", { class: "sure-query-bar" });
  const kpiHost = h("div");
  const breakdownHost = h("div");
  const quarterlyHost = h("div");
  const messageHost = h("p", { class: "sa-muted", role: "status" });
  let summary: Rec | null = null;
  let currentTaxYear = "2026";
  let currentFilingStatus = "single";
  let disposed = false;
  ctx.onCleanup(() => {
    disposed = true;
  });

  const renderSummary = (): void => {
    if (!summary) {
      replaceChildren(messageHost, muted("Run the estimate to load Schedule C income, expenses, Owner Draws and 2026 SE tax data."));
      return;
    }
    replaceChildren(
      kpiHost,
      kpiBar("sa-se-kpis", [
        { label: "Schedule C Net Profit", value: ratString(summary.scheduleCNetProfit), meta: "Income less expenses" },
        { label: "Owner Draws", value: ratString(summary.ownerDraws), meta: "Equity account draw activity" },
        { label: "SE Tax Total", value: ratString(summary.seTaxTotal), meta: "Social Security + Medicare" },
        { label: "Total Estimated Tax", value: ratString(summary.totalEstimatedTax), meta: "ESTIMATE ONLY — CONSULT CPA" },
      ]),
    );
    const rows: Array<[string, unknown]> = [
      ["Total Income", summary.incomeTotal],
      ["Total Expenses", summary.expenseTotal],
      ["Schedule C Net Profit", summary.scheduleCNetProfit],
      ["Owner Draws", summary.ownerDraws],
      ["Self-Employment Earnings Base", summary.seBase],
      ["Social Security Tax", summary.ssTax],
      ["Medicare Tax", summary.medicareTax],
      ["Additional Medicare Tax", summary.additionalMedicareTax],
      ["Total Self-Employment Tax", summary.seTaxTotal],
      ["Half SE Tax Deduction", summary.halfSeDeduction],
      ["Federal AGI", summary.federalAgi],
      ["Federal Taxable Income", summary.federalTaxableIncome],
      ["Federal Income Tax", summary.federalIncomeTax],
      ["Louisiana Income Tax (3.00% flat)", summary.louisianaIncomeTax],
      ["Total Estimated Tax", summary.totalEstimatedTax],
    ];
    replaceChildren(
      breakdownHost,
      dataTable("sa-se-breakdown-table", {
        columns: [
          { name: "item", label: "Line" },
          { name: "amount", label: "Amount", numeric: true },
        ],
        rows: rows.map(([item, amount], index) => ({
          id: `se-line-${index}`,
          item,
          amount: ratString(amount),
        })),
        emptyText: "No self-employed breakdown available.",
      }),
    );
    const quarterly = Array.isArray(summary.quarterlyInstallments) ? summary.quarterlyInstallments : [];
    replaceChildren(
      quarterlyHost,
      dataTable("sa-se-quarterly-table", {
        columns: [
          { name: "quarter", label: "Quarter" },
          { name: "dueDate", label: "Due date" },
          { name: "dueDateLabel", label: "Due" },
          { name: "amount", label: "Estimated payment", numeric: true },
        ],
        rows: quarterly.map((item: Rec) => ({
          id: String(item.quarter ?? ""),
          quarter: String(item.quarter ?? ""),
          dueDate: String(item.dueDate ?? ""),
          dueDateLabel: String(item.dueDateLabel ?? ""),
          amount: ratString(item.amount),
        })),
        emptyText: "No quarterly estimates.",
      }),
    );
    messageHost.textContent = `${String(summary.disclaimer ?? "ESTIMATE ONLY — CONSULT CPA")} · tax year ${currentTaxYear}`;
  };

  const loadSummary = async (taxYear: string, filingStatus: string): Promise<void> => {
    try {
      const data = await api<{ summary?: Rec }>(
        `/api/payroll/self-employed-summary?taxYear=${encodeURIComponent(taxYear)}&filingStatus=${encodeURIComponent(filingStatus)}`,
      );
      if (disposed) return;
      summary = data.summary ?? (data as Rec);
      currentTaxYear = taxYear;
      currentFilingStatus = filingStatus;
      renderSummary();
    } catch (error) {
      if (disposed) return;
      replaceChildren(messageHost, muted(errText(error)));
      notifyError(error);
    }
  };

  mountForm(queryHost, renderForm, getOptionalFormSpec("se-tax-query"), {
    initial: { taxYear: "2026", filingStatus: "single" },
    layout: "inline",
    hideTitle: true,
    submitLabel: "Estimate SE tax",
    onSubmit: async (values) => {
      const taxYear = val(values, "taxYear") || "2026";
      const filingStatus = val(values, "filingStatus") || "single";
      currentTaxYear = taxYear;
      currentFilingStatus = filingStatus;
      await loadSummary(taxYear, filingStatus);
    },
  });

  const recordDraw = async (): Promise<void> => {
    try {
      const data = await api<{ accounts?: Rec[] }>("/api/accounts?includeArchived=true");
      const accounts = data.accounts ?? [];
      const drawAccount = accounts.find((account) => /draw/i.test(String(account.name ?? "")) || String(account.code) === "3020" || String(account.code) === "3030");
      const cashAccount = accounts.find((account) => String(account.code) === "1010") ?? accounts.find((account) => ["BANK", "CASH"].includes(String(account.accountType)));
      if (!drawAccount || !cashAccount) {
        notify("error", "Owner draw and cash accounts are required.");
        return;
      }
      await api("/api/transactions/draft", {
        method: "POST",
        body: {
          postDate: todayIso(),
          description: "Owner draw (demo estimate)",
          splits: [
            { accountId: String(drawAccount.id), debit: "1000", memo: "Owner draw" },
            { accountId: String(cashAccount.id), credit: "1000", memo: "Owner draw" },
          ],
        },
      });
      notify("success", "Owner draw draft journal created.");
      await loadSummary(currentTaxYear, currentFilingStatus);
    } catch (error) {
      notifyError(error);
    }
  };

  const print = (): void => {
    const params = new URLSearchParams({
      format: "html",
      taxYear: currentTaxYear,
      filingStatus: currentFilingStatus,
    });
    if (ctx.session.activeCompanyId) params.set("companyId", ctx.session.activeCompanyId);
    if (ctx.session.activeBookId) params.set("bookId", ctx.session.activeBookId);
    window.open(`/api/reports/self-employed-tax?${params.toString()}`, "_blank", "noopener");
  };

  replaceChildren(
    root,
    screenHeader(
      "Payroll",
      "Self-Employed Tax & Draws",
      actionButton("sa-se-record-draw", "Record Owner Draw", () => void recordDraw(), {
        disabled: !canJournalDraft(ctx.session),
      }),
      actionButton("sa-se-print", "Print SE Tax Report", print),
    ),
    section(
      "2026 Schedule C & SE estimator",
      muted("ESTIMATE ONLY — CONSULT CPA. 2026 Federal SE/FICA and Louisiana 3.00% flat estimator; Owner Draws tracked from equity."),
      queryHost,
      messageHost,
    ),
    kpiHost,
    section("Breakdown", breakdownHost),
    section("Quarterly estimates", quarterlyHost),
  );
  void loadSummary("2026", "single");
  return { element: root };
}

function ratToNumber(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number(value) || 0;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "object" && value !== null && "num" in value && "denom" in value) {
    const num = Number((value as Rec).num);
    const denom = Number((value as Rec).denom);
    return denom === 0 ? 0 : num / denom;
  }
  return 0;
}

function addNumber(left: number, value: unknown): number {
  return left + ratToNumber(value);
}
