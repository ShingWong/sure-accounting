// SPDX-License-Identifier: MIT
// Product-domain Settings → Invoice branding panel. Renders text fields with
// the generated sure-factor form and logo controls/previews with sure-ui h().
// Logo previews parse the server-sanitized canonical SVG with DOMParser (no
// HTML sink, no innerHTML) and validate the allowlisted element/attribute set
// again in the browser.

import { h, replaceChildren } from "@shing.wong/sure-ui";
import renderForm from "./generated/form.ts";
import renderTable from "./generated/data-table.ts";
import { api } from "./api.ts";
import {
  canCompanyManage,
  canReportRead,
  clearConflictBanner,
  errorMessage,
  field,
  isConflictError,
  mountForm,
  muted,
  notify,
  section,
  val,
} from "./helpers.ts";
import type { ScreenContext, ScreenHandle } from "./screens.ts";
import { openConfirmDialog } from "./dialogs.ts";

type Rec = Record<string, any>;

const SVG_MAX_BYTES = 32768;
const ALLOWED_SVG_TAGS = new Set([
  "svg", "g", "title", "desc", "defs", "path", "rect", "circle", "ellipse",
  "line", "polyline", "polygon", "text", "tspan", "lineargradient", "radialgradient", "stop",
]);

function errorWithCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    const message = errorMessage(error);
    return code ? `${code}: ${message}` : message;
  }
  return errorMessage(error);
}

function brandingSpec(branding: Rec): Record<string, unknown> {
  return {
    id: "branding",
    title: "Invoice branding",
    fields: [
      field("brandingDisplayName", "Display name", { type: "text", maxLength: 200 }),
      field("brandingLegalName", "Legal name", { type: "text", maxLength: 200 }),
      field("brandingAddressLines", "Address lines (one per line)", { control: "textarea", type: "text" }),
      field("brandingEmail", "Email", { inputType: "email", type: "email", maxLength: 254 }),
      field("brandingPhone", "Phone", { type: "text", maxLength: 64 }),
      field("brandingWebsite", "Website", { inputType: "text", type: "text", maxLength: 300, help: "http:// or https:// URL" }),
      field("brandingTaxId", "Tax ID", { type: "text", maxLength: 64 }),
      field("brandingInvoicePrefix", "Invoice prefix", { type: "text", maxLength: 20 }),
      field("brandingInvoiceNumberPattern", "Invoice number pattern", {
        type: "text",
        maxLength: 100,
        help: "Pattern containing {seq}; supports {prefix}, {year}, {seq}",
      }),
      field("brandingAccentColor", "Accent color", { type: "text", maxLength: 7, placeholder: "#1f5f8b" }),
      field("brandingInvoiceTerms", "Invoice terms", { control: "textarea", type: "text" }),
      field("brandingPaymentInstructions", "Payment instructions", { control: "textarea", type: "text" }),
      field("brandingInvoiceFooter", "Invoice footer", { control: "textarea", type: "text" }),
    ],
    defaults: {
      displayName: branding.displayName ?? "",
      legalName: branding.legalName ?? "",
      addressLines: Array.isArray(branding.addressLines) ? branding.addressLines.join("\n") : "",
      email: branding.email ?? "",
      phone: branding.phone ?? "",
      website: branding.website ?? "",
      taxId: branding.taxId ?? "",
      invoicePrefix: branding.invoicePrefix ?? "INV-",
      invoiceNumberPattern: branding.invoiceNumberPattern ?? "{prefix}{year}-{seq}",
      accentColor: branding.accentColor ?? "#1f5f8b",
      invoiceTerms: branding.invoiceTerms ?? "",
      paymentInstructions: branding.paymentInstructions ?? "",
      invoiceFooter: branding.invoiceFooter ?? "",
    },
  };
}

const SVG_NS = "http://www.w3.org/2000/svg";
const ALLOWED_SVG_ATTRS = new Set([
  "viewBox", "preserveAspectRatio", "xmlns", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
  "cx", "cy", "r", "rx", "ry", "d", "points", "pathLength", "transform",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin",
  "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "stroke-opacity", "opacity",
  "font-family", "font-size", "font-weight", "font-style", "font-variant", "text-anchor",
  "dominant-baseline", "letter-spacing", "word-spacing", "dx", "dy", "rotate", "textLength",
  "lengthAdjust", "offset", "stop-color", "stop-opacity", "gradientUnits", "gradientTransform",
  "spreadMethod", "fx", "fy", "fr", "clip-path", "clip-rule", "mask", "vector-effect",
]);

function parseSanitizedSvg(source: string, monochrome: boolean, alt: string, maxHeight: number): Element | null {
  let parsed: Document;
  try {
    parsed = new DOMParser().parseFromString(source, "image/svg+xml");
  } catch {
    return null;
  }
  const root = parsed.documentElement;
  if (!root || root.tagName.toLowerCase() !== "svg") return null;
  if (root.namespaceURI !== SVG_NS) return null;
  for (const bad of Array.from(root.querySelectorAll("script, foreignObject, style, image, use"))) bad.remove();
  for (const node of [root, ...Array.from(root.querySelectorAll("*"))]) {
    const tag = node.tagName.toLowerCase();
    if (node.namespaceURI !== SVG_NS || !ALLOWED_SVG_TAGS.has(tag)) {
      node.remove();
      continue;
    }
    for (const attr of Array.from(node.attributes)) {
      if (!ALLOWED_SVG_ATTRS.has(attr.name) || /^on/i.test(attr.name) || /javascript:|data:|vbscript:|url\s*\(|@import/i.test(attr.value)) {
        node.removeAttribute(attr.name);
      } else if (monochrome && attr.name === "fill" && attr.value !== "none") {
        node.setAttribute(attr.name, "currentColor");
      } else if (monochrome && attr.name === "stroke" && attr.value !== "none") {
        node.setAttribute(attr.name, "currentColor");
      }
    }
  }
  if (monochrome) root.setAttribute("fill", "currentColor");
  const clone = document.importNode(root, true) as Element;
  // Strip any id attributes so previews never collide with form field IDs.
  for (const node of [clone, ...Array.from(clone.querySelectorAll("*"))]) {
    node.removeAttribute("id");
    node.removeAttribute("aria-labelledby");
    node.removeAttribute("aria-describedby");
  }
  clone.setAttribute("role", "img");
  clone.setAttribute("aria-label", alt || "Company logo");
  clone.setAttribute("data-logo-preview", monochrome ? "monochrome" : "light");
  if (clone.hasAttribute("width")) clone.removeAttribute("width");
  if (clone.hasAttribute("height")) clone.removeAttribute("height");
  const height = Number.isFinite(maxHeight) ? Math.max(4, Math.min(300, maxHeight)) : 48;
  clone.setAttribute("height", String(Math.round(height * 1.333)));
  clone.setAttribute("focusable", "false");
  return clone;
}

export function renderBrandingPanel(ctx: ScreenContext): HTMLElement {
  const root = h("div", { class: "sa-branding-panel" });
  if (!ctx.session.modules.subledgers) {
    replaceChildren(root, muted("Invoice branding requires the subledgers module."));
    return root;
  }
  if (!canReportRead(ctx.session)) {
    replaceChildren(root, muted("This role cannot read company branding."));
    return root;
  }
  const editable = canCompanyManage(ctx.session);
  const summaryHost = h("div", { class: "sa-table-wrap" });
  const editHost = h("div");
  const logoHost = h("div");
  const inlineError = h("p", { class: "sure-form__error", role: "alert" });
  inlineError.hidden = true;
  let branding: Rec | null = null;
  let formController: ReturnType<typeof mountForm> | null = null;
  let dirty = false;

  const setError = (message: string): void => {
    inlineError.textContent = message;
    inlineError.hidden = message.length === 0;
  };

  const renderSummary = (): void => {
    if (!branding) {
      replaceChildren(summaryHost, muted("Loading branding…"));
      return;
    }
    const rows = [
      { id: "display", field: "Display name", value: branding.displayName ?? "" },
      { id: "legal", field: "Legal name", value: branding.legalName ?? "" },
      { id: "address", field: "Address", value: Array.isArray(branding.addressLines) ? branding.addressLines.join(", ") : "" },
      { id: "contact", field: "Contact", value: [branding.email, branding.phone, branding.website].filter(Boolean).join(" · ") },
      { id: "tax", field: "Tax ID", value: branding.taxId ?? "" },
      { id: "numbering", field: "Invoice numbering", value: `${branding.invoicePrefix ?? ""} · ${branding.invoiceNumberPattern ?? ""}` },
      { id: "accent", field: "Accent color", value: branding.accentColor ?? "" },
      { id: "terms", field: "Terms", value: branding.invoiceTerms ?? "" },
      { id: "payment", field: "Payment instructions", value: branding.paymentInstructions ?? "" },
      { id: "footer", field: "Footer", value: branding.invoiceFooter ?? "" },
      { id: "logo", field: "Logo", value: branding.logoSvg ? `inline SVG (${branding.logoAlt ?? "no alt"}) · ${branding.logoMaxHeightPt ?? 48}pt${branding.logoMonochrome ? " · monochrome" : ""} · SHA-256 ${String(branding.logoSha256 ?? "").slice(0, 12)}…` : "none (wordmark fallback)" },
      { id: "version", field: "Version", value: String(branding.version ?? 0) },
    ];
    replaceChildren(
      summaryHost,
      renderTable({
        columns: [
          { name: "field", label: "Branding property" },
          { name: "value", label: "Value" },
        ],
        rows,
        idKey: "id",
      }) as HTMLElement,
    );
  };

  const renderEditForm = (force = false): void => {
    if (!branding) return;
    if (!force && dirty && formController) return;
    dirty = false;
    formController = mountForm(editHost, renderForm, brandingSpec(branding), {
      initial: {

        brandingDisplayName: branding!.displayName ?? "",
        brandingLegalName: branding!.legalName ?? "",
        brandingAddressLines: Array.isArray(branding!.addressLines) ? branding!.addressLines.join("\n") : "",
        brandingEmail: branding!.email ?? "",
        brandingPhone: branding!.phone ?? "",
        brandingWebsite: branding!.website ?? "",
        brandingTaxId: branding!.taxId ?? "",
        brandingInvoicePrefix: branding!.invoicePrefix ?? "INV-",
        brandingInvoiceNumberPattern: branding!.invoiceNumberPattern ?? "{prefix}{year}-{seq}",
        brandingAccentColor: branding!.accentColor ?? "#1f5f8b",
        brandingInvoiceTerms: branding!.invoiceTerms ?? "",
        brandingPaymentInstructions: branding!.paymentInstructions ?? "",
        brandingInvoiceFooter: branding!.invoiceFooter ?? "",
      },
      submitLabel: "Save branding",
      onChange: () => {
        dirty = true;
      },
      onSubmit: async (values) => {
        setError("");
        const optional = (name: string): string | null => {
          const value = val(values, name);
          return value.length > 0 ? value : null;
        };
        const address = values.brandingAddressLines ?? "";
        const payload = {
          expectedVersion: Number(branding?.version ?? 0),
          displayName: optional("brandingDisplayName"),
          legalName: optional("brandingLegalName"),
          addressLines: address.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0),
          email: optional("brandingEmail"),
          phone: optional("brandingPhone"),
          website: optional("brandingWebsite"),
          taxId: optional("brandingTaxId"),
          invoicePrefix: optional("brandingInvoicePrefix"),
          invoiceNumberPattern: optional("brandingInvoiceNumberPattern"),
          accentColor: optional("brandingAccentColor"),
          invoiceTerms: optional("brandingInvoiceTerms"),
          paymentInstructions: optional("brandingPaymentInstructions"),
          invoiceFooter: optional("brandingInvoiceFooter"),
        };
        try {
          const result = await api<{ branding: Rec }>("/api/branding", { method: "PUT", body: payload });
          branding = result.branding;
          dirty = false;
          clearConflictBanner();
          notify("success", "Invoice branding saved.");
          renderAll(true);
        } catch (error) {
          if (isConflictError(error)) {
            dirty = false;
            await ctx.resync(error, async () => {
              await loadBranding(true);
            });
            return;
          }
          setError(errorWithCode(error));
          throw error;
        }
      },
    });
  };

  const renderLogoPanel = (): void => {
    if (!branding) return;
    const logoSvg = branding.logoSvg ? String(branding.logoSvg) : null;
    const lightHost = h("div", { class: "sa-logo-preview sa-logo-preview--light", "data-preview": "light" });
    const monoHost = h("div", { class: "sa-logo-preview sa-logo-preview--mono", "data-preview": "monochrome" });
    const wordmark = h("p", { id: "sa-branding-wordmark", class: "sa-logo-wordmark" });
    const alt = String(branding.logoAlt ?? "");
    const maxHeight = Number(branding.logoMaxHeightPt ?? 48);
    const monochrome = Boolean(branding.logoMonochrome);
    if (logoSvg) {
      const lightSvg = parseSanitizedSvg(logoSvg, false, alt || "Company logo", maxHeight);
      const monoSvg = parseSanitizedSvg(logoSvg, true, alt || "Company logo", maxHeight);
      replaceChildren(lightHost, lightSvg ?? muted("Logo preview unavailable"));
      replaceChildren(monoHost, monoSvg ?? muted("Logo preview unavailable"));
      wordmark.textContent = `Alt text: ${alt || "(none)"} · max height ${maxHeight}pt · ${monochrome ? "monochrome currentColor" : "full color"} · wordmark fallback: ${branding.displayName || branding.legalName || ""}`;
    } else {
      replaceChildren(lightHost, h("p", { class: "sa-logo-fallback" }, String(branding.displayName || branding.legalName || "Company")));
      replaceChildren(monoHost, h("p", { class: "sa-logo-fallback" }, String(branding.displayName || branding.legalName || "Company")));
      wordmark.textContent = `No logo uploaded — wordmark fallback active: ${branding.displayName || branding.legalName || ""}`;
    }

    if (!editable) {
      replaceChildren(logoHost, h("div", { class: "sa-split-layout" }, lightHost, monoHost), wordmark);
      return;
    }

    const fileInput = h("input", {
      id: "sa-branding-file",
      type: "file",
      accept: ".svg,image/svg+xml",
      "aria-label": "Logo SVG file",
      onchange: async () => {
        setError("");
        const file = fileInput.files?.[0];
        if (!file) return;
        if (file.size > SVG_MAX_BYTES) {
          setError(`E_SVG: logo file exceeds ${SVG_MAX_BYTES} bytes`);
          return;
        }
        const text = await file.text();
        svgArea.value = text;
      },
    }) as HTMLInputElement;
    const svgArea = h("textarea", {
      id: "sa-branding-svg",
      class: "sure-form__input",
      "aria-label": "Paste inline SVG",
      rows: 4,
      placeholder: "Paste inline SVG markup (max 32 KiB, no scripts, remote URLs or CSS imports)",
    }) as HTMLTextAreaElement;
    const altInput = h("input", {
      id: "sa-branding-alt",
      class: "sure-form__input",
      type: "text",
      "aria-label": "Logo alt text",
      value: alt,
      placeholder: "Example Company logo",
    }) as HTMLInputElement;
    const heightInput = h("input", {
      id: "sa-branding-max-height",
      class: "sure-form__input",
      type: "number",
      min: 4,
      max: 300,
      "aria-label": "Logo max height (pt)",
      value: String(maxHeight),
    }) as HTMLInputElement;
    const monoInput = h("input", {
      id: "sa-branding-monochrome",
      type: "checkbox",
      checked: monochrome,
      "aria-label": "Monochrome logo (currentColor)",
    }) as HTMLInputElement;
    const uploadButton = h(
      "button",
      {
        id: "sa-branding-logo-upload",
        type: "button",
        class: "btn-primary",
        onclick: async () => {
          setError("");
          let svg = svgArea.value.trim();
          if (!svg) {
            const file = fileInput.files?.[0];
            if (file) svg = await file.text();
          }
          if (!svg) {
            setError("Choose an .svg file or paste inline SVG markup.");
            return;
          }
          if (new TextEncoder().encode(svg).length > SVG_MAX_BYTES) {
            setError(`E_SVG: logo exceeds ${SVG_MAX_BYTES} bytes`);
            return;
          }
          const maxHeightValue = Number(heightInput.value || 48);
          if (!Number.isInteger(maxHeightValue) || maxHeightValue < 4 || maxHeightValue > 300) {
            setError("E_BRANDING_INVALID: max height must be an integer between 4 and 300");
            return;
          }
          try {
            const result = await api<{ branding: Rec }>("/api/branding/logo", {
              method: "POST",
              body: {
                svg,
                alt: altInput.value.trim() || null,
                maxHeight: maxHeightValue,
                monochrome: monoInput.checked,
                expectedVersion: Number(branding?.version ?? 0),
              },
            });
            branding = result.branding;
            clearConflictBanner();
            notify("success", logoSvg ? "Logo replaced." : "Logo uploaded and sanitized.");
            renderAll(true);
          } catch (error) {
            if (isConflictError(error)) {
              await ctx.resync(error, async () => {
                await loadBranding(true);
              });
              return;
            }
            setError(errorWithCode(error));
            notify("error", errorWithCode(error));
          }
        },
      },
      logoSvg ? "Replace logo" : "Upload logo",
    );
    const removeButton = h(
      "button",
      {
        id: "sa-branding-logo-remove",
        type: "button",
        class: "btn-secondary",
        disabled: !logoSvg,
        onclick: async () => {
          setError("");
          if (!logoSvg) return;
          const confirmed = await openConfirmDialog({
            title: "Remove company logo?",
            detail: "Remove the uploaded invoice logo and fall back to the wordmark on future documents?",
            confirmLabel: "Remove logo",
            danger: true,
          });
          if (!confirmed) return;
          try {
            const result = await api<{ branding: Rec }>("/api/branding/logo", {
              method: "DELETE",
              body: { expectedVersion: Number(branding?.version ?? 0) },
            });
            branding = result.branding;
            clearConflictBanner();
            notify("success", "Logo removed — wordmark fallback active.");
            renderAll(true);
          } catch (error) {
            if (isConflictError(error)) {
              await ctx.resync(error, async () => {
                await loadBranding(true);
              });
              return;
            }
            setError(errorWithCode(error));
            notify("error", errorWithCode(error));
          }
        },
      },
      "Remove logo",
    );

    const controls = h(
      "div",
      { class: "sa-row" },
      h("label", { class: "sa-field", for: "sa-branding-file" }, h("span", null, "Logo SVG file"), fileInput),
      h("label", { class: "sa-field", for: "sa-branding-alt" }, h("span", null, "Alt text"), altInput),
      h("label", { class: "sa-field", for: "sa-branding-max-height" }, h("span", null, "Max height (pt)"), heightInput),
      h("label", { class: "sa-check", for: "sa-branding-monochrome" }, monoInput, " Monochrome (currentColor)"),
    );
    replaceChildren(
      logoHost,
      h("div", { class: "sa-split-layout" }, lightHost, monoHost),
      wordmark,
      controls,
      h("label", { class: "sa-field", for: "sa-branding-svg" }, h("span", null, "Paste SVG"), svgArea),
      h("div", { class: "sa-form__actions" }, uploadButton, removeButton),
    );
  };

  const renderAll = (forceEdit = false): void => {
    renderSummary();
    if (editable) renderEditForm(forceEdit);
    else replaceChildren(editHost, muted("Branding editing requires company_owner or system_admin."));
    renderLogoPanel();
  };

  const loadBranding = async (forceEdit = false): Promise<void> => {
    try {
      const data = await api<{ branding: Rec }>("/api/branding");
      branding = data.branding;
      setError("");
      renderAll(forceEdit);
    } catch (error) {
      setError(errorWithCode(error));
      if (!branding) replaceChildren(editHost, muted(errorWithCode(error)));
    }
  };

  replaceChildren(
    root,
    inlineError,
    summaryHost,
    h("h3", null, "Edit branding"),
    editHost,
    h("h3", null, "Logo"),
    logoHost,
  );
  void loadBranding(true);
  return root;
}

export function brandingSettingsScreen(ctx: ScreenContext): ScreenHandle {
  const element = h("div", { class: "sa-screen" }, section("Branding", renderBrandingPanel(ctx)));
  return { element };
}
