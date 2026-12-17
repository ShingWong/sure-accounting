<!-- SPDX-License-Identifier: MIT -->
# Company Branding & Branded Invoice Documents

`company_branding` stores one branding row per company (module:
`subledgers`). It drives branded invoice, credit-note, bill and bill-credit
documents rendered deterministically through `@shing.wong/sure-document`.

## Branding fields and defaults

| Field | Storage / fallback |
| --- | --- |
| Display name | `display_name`; falls back to `companies.legal_name` (or `Default Company` in simple profiles) |
| Legal name | `legal_name`; falls back to `companies.legal_name` |
| Address | `address_lines` JSON array (max 10 lines, 200 chars each) |
| Contact | `email`, `phone`, `website` (http/https only), `tax_id` |
| Invoice content | `invoice_footer`, `invoice_terms`, `payment_instructions` (max 4,000 chars each) |
| Numbering | `invoice_prefix` (default `INV-`), `invoice_number_pattern` (default `{prefix}{year}-{seq}`) |
| Accent | `accent_color` 6-digit hex (default `#1f5f8b`) |
| Logo | `logo_svg` canonical sanitized SVG, `logo_sha256`, `logo_alt`, `logo_max_height_pt` (4–300, default 48), `logo_monochrome` |
| Concurrency | `version`, `created_at`, `updated_at` (optimistic `expectedVersion`) |

Text values are trimmed and reject control characters and over-length input
with `E_BRANDING_INVALID`. An unknown company fails with `E_COMPANY_NOT_FOUND`.
`getBranding` returns defaults with `version: 0` when no row exists yet;
`setBranding` / `upsertBranding` creates or updates the single row.

## Logo sanitization contract

Logos are **plain inline SVG only**; remote URLs, data URLs, HTML, raw
`<img src>` payloads or non-UTF-8 base64 are rejected. Accepted input is either
a raw SVG string (`svg`) or strict base64 (`base64`) via API/CLI; CLI file
reads enforce regular-file/non-symlink checks and the 32 KiB bound.

- Maximum size is `SVG_LIMITS.maxBytes` (**32,768 bytes**, UTF-8) from
  `@shing.wong/sure-document@^0.3.1`; larger inputs fail `E_SVG`.
- The text is parsed by `sanitizeInlineSvg(svg, { alt, monochrome })`
  (allowlist elements/attributes, strict value grammars, no scripts/event
  handlers/`foreignObject`/`<style>`/CSS `url()`/`@import`/`href`/`use`,
  no nested `<svg>`, bounded elements/depth). Sanitizer failures map to
  `E_SVG` with the document error detail.
- The canonical re-serialized SVG and its SHA-256 (`logo_sha256`) are stored;
  `logo_alt`, `logo_max_height_pt` and `logo_monochrome` are stored alongside.
- `clearBrandingLogo` removes the SVG/hash/alt so invoice documents use the
  wordmark fallback (`display_name` or `legal_name`).

## API

All routes are same-origin, require CSRF on mutation, resolve the active
`{companyId, bookId}` scope and write an audit event (`audit_events` when the
auth module is active):

| Route | Auth | Body |
| --- | --- | --- |
| `GET /api/branding` | `report:read` | — |
| `PUT /api/branding` | `company:manage` (`company_owner`/`system_admin`) | branding text fields + optional `expectedVersion` |
| `POST /api/branding/logo` | `company:manage` | `{ svg }` or `{ base64 }`, optional `alt`, `maxHeight`, `monochrome`, `expectedVersion`; `src`/`url`/`href` keys are rejected |
| `DELETE /api/branding/logo` | `company:manage` | `{ expectedVersion? }` |

Stale versions return `409 E_CONFLICT`; validation errors return `422`
`E_BRANDING_INVALID`/`E_SVG`. Responses are `{ ok: true, data: { branding } }`.

## CLI

```sh
sure-accounting branding show --db ./data/accounting.db
sure-accounting branding set --db ./data/accounting.db \
  --display-name "Example Company" --legal-name "Example Company LLC" \
  --address "100 Synthetic Way|Demo City, ST 00000" \
  --email "$COMPANY_EMAIL" --website https://example.invalid \
  --footer "Thank you for your business." --terms "Net 30." \
  --payment-instructions "Pay by ACH to the account shown on the invoice." \
  --invoice-prefix "INV-" --color "#1f5f8b" --expected-version 1
sure-accounting branding logo --db ./data/accounting.db --file ./logo.svg \
  --alt "Example Company logo" --max-height 44 --monochrome
sure-accounting branding clear-logo --db ./data/accounting.db
```

Set `COMPANY_EMAIL` to a valid synthetic/company address (the demo uses a
reserved `@example.invalid` address). `branding.logo` also accepts `--content '<svg…>'` (or `--content <base64>
--base64`) and `--file -` for stdin; `--agent` accepts the same keys in JSON
(`company-id`, `display-name`, `address`, `file`, etc.). Secrets are rejected in
argv by the normal CLI envelope rules.

## Web UI

**Settings → Invoice branding** (requires `subledgers`, `report:read` to view
and `company:manage`/`company_owner` to edit) renders:

- a read-only branding summary table (display/legal name, address, contact,
  tax id, numbering, accent, terms/payment instructions/footer, logo metadata
  + SHA-256, version) and a generated edit form for all text fields
  (`GET/PUT /api/branding` with optimistic `expectedVersion`; stale writes show
  the 409 conflict banner and resync to the latest server values; validation
  errors `E_BRANDING_INVALID` are displayed inline/toast);
- logo controls accepting a bounded `.svg` file (`input type=file` via
  `sure-ui h()`, client cap 32 KiB) or pasted SVG text, plus `alt`,
  `maxHeight` (pt) and `monochrome` controls, **Upload/Replace logo** and
  **Remove logo** buttons (`POST/DELETE /api/branding/logo`). The server does
  authoritative sanitization; `E_SVG` rejections are shown without mutating
  the stored logo. Sanitized previews render the canonical inline SVG on a
  light/print surface and a monochrome `currentColor` preview with `role="img"`
  and the configured `alt` text (`DOMParser` import, no HTML sink), and
  removing the logo verifies the wordmark fallback preview/text.

Invoices and Bills detail actions expose **Preview / print view** (a scoped
new-tab request to `/api/invoices/:id/document` or `/api/bills/:id/document`
carrying validated `companyId`/`bookId` query parameters), **Download HTML**
and **Download JSON** (`format=html|json&download=1`; preserves the sandbox
CSP and `X-Frame-Options: DENY`). AR invoice email actions are enabled only
when the lazy MailPort/`mail` module is configured and the role has
`invoice:manage`; otherwise the detail shows a clear disabled hint. Production
invoice/bill print views never silently switch companies (scope query matches
the active company/book; header/query conflicts return 400).

## Branded invoice document

`@shing.wong/sure-accounting-reports` adds a generated sure-factor document
part `packages/reports/catalog/components/invoice.yaml` and the
`invoice.ts` projection. It renders `invoice`, `credit_note`, `bill` and
`bill_credit` legal documents from the stored invoice, entries, posted payment
applications, customer/vendor and `company_branding` data.

- **Layout:** letter portrait, repeated header/footer zones (footer left
  keeps the configured invoice footer, center terms, right page number),
  inline SVG logo (`kind: "image"` with `svg`, `alt`, `maxHeight`,
  `monochrome`, `fallback: "wordmark"` and `wordmark = display/legal name`) —
  never a non-empty `src`; company legal name/address/contact/tax id; document
  title and number/dates/currency positioned dynamically below the right-hand
  company header (`max(88, rightY + 6)`), never overlapping it; bill-to;
  fixed multi-page panels computed from the printable body with repeated
  headers; subtotal/tax/total/paid/balance due and payment instructions/terms/
  footer summary rendered cleanly only on the final sheet, never over rows or
  the footer. `voided` documents show a VOIDED notice and `0.00` balance due;
  `credit_note`/`bill_credit` documents use signed credit-appropriate labels
  (`Credit Total`, `Credit Applied`, `Credit Remaining`) instead of positive
  `Balance Due`. Fractional line quantities are formatted exactly.
- **Closed-grammar guards:** the invoice part and renderer enforce exact
  identities before output (including JSON):
  `totals.subtotal == sum(lines.amount)`,
  `totals.tax == sum(lines.taxAmount)`,
  `totals.subtotal + totals.tax == totals.total`,
  `totals.paid <= totals.total`,
  `totals.balance_due == totals.total - totals.paid`, plus non-negative guard
  totals and the generated `totals.tax_guard == sum(rows.taxGuard)` guard
  (9 guards total). Exact BigInt assertions run inside
  `renderInvoiceDocumentPayload` before output, so tampered lines, coprime
  denominators and empty line arrays fail closed as `ReportError`
  (`E_REPORT_GUARD`, `details.guard = "E_GUARD"`) before any HTML/JSON is
  emitted.
- **No external resources:** emitted HTML uses sure-document's inline SVG and
  sure-ui CSS, has `@page`, and contains no `<img>`, `<link>`, `<script>`,
  `@import`, or network URL. API HTML responses carry
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox`
  plus `X-Frame-Options: DENY` and `nosniff`.
- **Formats:** deterministic HTML and JSON (`schema:
  "sure-accounting-invoice-document/1"` with exact rational wire totals and
  display rows). Golden snapshot:
  `packages/reports/test/goldens/invoice-document.golden.json`; tests cover
  golden bytes, wordmark fallback when cleared, malicious SVG rejection and
  tampered-total `E_GUARD` failures.

### CLI report

```sh
sure-accounting report invoice --db ./data/accounting.db \
  --invoice-id <document-id> --format html --out ./data/invoice.html
sure-accounting --agent '{"command":"report","args":{"db":"./data/accounting.db","type":"invoice","invoice-id":"<id>","format":"json","out":"./data/invoice.json"}}'
```

### API

- `GET /api/invoices/:id/document?format=html|json&download=true|false&generatedAt=YYYY-MM-DD`
  (and `/api/bills/:id/document` for AP documents) — requires `report:read`;
  `format=json` returns the JSON preview envelope unless `download=1`; HTML
  returns the CSP-sandboxed document. Accepts membership/book-validated
  `companyId`/`bookId` query scope for header-less print/new-tab views;
  header/query scope conflicts return 400 `E_CLI_ARGS`.
- `GET /api/reports/invoice?invoiceId=<id>&format=html|json` — same artifact
  through the reports endpoint (also accepts validated query scope).
