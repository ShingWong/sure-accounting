<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-reports

**Status:** Release Candidate 3 (`0.1.0-rc.3`, 2026-12-17) — Phase 6B reports implemented plus branded invoice/credit-note/bill document (`invoice.yaml`, 9 exact `E_GUARD` identities including `taxGuard`, HTML/JSON) with RC2 review remediation (exact BigInt assertions, wrapped guard errors, dynamic multi-page final-sheet layout, corrected credit-note/bill-credit/voided presentation, regenerated goldens); 11 report types + invoice document; published on npm.

Deterministic, print-ready financial reports and branded legal-document
projections built on `@shing.wong/sure-document@^0.3.1` and `sure-factor`
document-part definitions.
There is zero headless browser, zero hand-rolled report HTML, and no floating
point ledger arithmetic.

## Reports

| Report type | Layout / guards |
| --- | --- |
| `trial-balance` | Unadjusted / adjusted / post-closing trial balance with exact debit, credit and balance columns, optional comparative prior period, and `E_GUARD` proofs (`total_debit == total_credit`, `balance == 0`, row sums). |
| `gl-detail` | Multi-page flowing general-ledger detail with per-account opening/closing totals and exact running balances; guard ties opening + debits − credits to closing. |
| `income-statement` | Period, year-to-date and optional comparative prior-period P&L with natural income/expense signs and net-income guards. |
| `balance-sheet` | Statement of financial position as of a date with comparative prior period and `Assets == Liabilities + Equity` guards. |
| `cash-flow` | Indirect-method operating, investing and financing cash flows reconciled from beginning cash to ending cash. |
| `journal-register` | Journal entry register and audit trail (lifecycle actors, reversals, attachments, WORM links) with balanced debit/credit guards. |
| `worm-certificate` | WORM provenance verification certificate with chain genesis/root/head, per-entry hashes, hybrid signature algorithms and complete S3 Object Lock retention receipts; fails closed when enabled/empty books lack a successful `wormVerify` callback, canonical JSON is missing/corrupt, receipts are incomplete, or chain links/signatures/statuses fail. |
| `ar-aging` | Accounts-receivable aging projection over posted/paid invoices and applied payments with exact rational outstanding totals and 1–30 / 31–60 / 61–90 / 90+ buckets; supports `--as-of` and currency scoping. |
| `ap-aging` | Accounts-payable aging projection over posted/paid bills and payments with the same exact bucket/total contract. |
| `vendor-tax` | 1099/tax vendor summary over a calendar year with bill/payment counts, exact total billed/paid and masked tax-id last 4 (`--year`, `--currency`). |
| `budget-variance` | Budget vs actual projection for a budget id with exact budget, actual and variance columns/totals plus multi-currency guard (`--budget-id`, optional dates/currency). |
| `invoice` | Branded invoice / credit-note / bill / bill-credit legal document (RC2): inline SVG logo or wordmark fallback (`sanitizeInlineSvg`, alt/maxHeight/monochrome) from `company_branding`, flowing multi-page line table, exact `E_GUARD` subtotal/tax/total/paid/balance-due checks before HTML/JSON, deterministic golden snapshot (`--invoice-id` or `/api/{invoices,bills}/:id/document`). |

## Declarative layout + document parts

- `catalog/components/*.yaml` holds the twelve `sure-factor` document parts
  (`family`, `data.projection`, `print`, `guards`, `fixture`, `sure_ui`),
  including RC2 `invoice.yaml`.
- `scripts/generate-parts.mjs` loads each YAML, runs
  `validateDocumentPart` / `unpublishedBlocks` / `generateReportModule` from
  `@shing.wong/sure-factor`, and writes the generated contract modules to the
  gitignored `src/generated/` directory during `npm run build`. Generated files
  are never hand-edited.
- `src/views.ts` consumes the generated `GUARDS` as the guard source of truth
  and builds a flow-mode `sure-document` layout per report (letter portrait or
  landscape, running headers/footers, `Page N of M`, sheet furniture and a
  flowing table with repeated headers).
- `src/format.ts` wraps sure-document's `@page` output in a standalone
  `<!doctype html>` HTML shell (utf-8 charset, escaped title, shared
  `@shing.wong/sure-ui/compose` CSS and compact print cell padding matching
  `rowHeight`) and implements exact BigInt decimal formatting, formula-safe CSV
  escaping and bounded guard scaling (exact BigInt identity assertions run
  before `renderDocument`).

## Mathematical guards

Guards are evaluated by `sure-document`'s closed grammar before any HTML is
produced. The catalog guard set includes expressions such as:

```text
totals.total_debit == totals.total_credit
totals.balance == 0
count(rows.account) == 0 or totals.total_debit == sum(rows.debitGuard)
totals.period_net_income == totals.period_income - totals.period_expense
totals.total_assets == totals.total_liabilities + totals.total_equity
totals.beginning_cash + totals.net_change == totals.ending_cash
totals.errors == 0
```

All accounting identities are asserted in exact `BigInt` rational arithmetic
before `renderDocument`. Guard numbers are then converted to a bounded common
integer scale (`sum(|scaled_i|) <= Number.MAX_SAFE_INTEGER`); oversized exact
scales fail closed with `E_REPORT_NUMERIC`, while coprime-denominator families
whose lcm exceeds the safe range degrade to a bounded scale after exact
verification so reports remain available without unbounded lcm work. YAML
empty-row guards require both zero rows and zero totals. A failed guard throws
`ReportError` with code `E_REPORT_GUARD`, `guardCode: "E_GUARD"` and
`details.guard: "E_GUARD"`. The underlying `sure-document` error code is
`E_GUARD`.

## Programmatic API

```js
import { openDriver } from "@shing.wong/sure-accounting-host-node";
import { generateReport, renderReportPayload } from "@shing.wong/sure-accounting-reports";

const driver = await openDriver({ engine: "sqlite", path: "./data/accounting.db" });
const artifact = await generateReport({
  type: "trial-balance",
  driver,
  scope: { companyId: "default", bookId: "<book-id>" },
  options: { asOf: "2026-12-31", basis: "adjusted", comparative: true, currency: "USD" },
  format: "html",
});
console.log(artifact.content, artifact.htmlSha256, artifact.sheets, artifact.guards);
```

`renderReportPayload(payload, { format })` is pure and synchronous for
fixtures and benchmarks. Only the requested format is materialized (`html`,
`json` or `csv`); the other two artifact fields remain empty strings. JSON
uses the deterministic `sure-accounting-report/1` envelope (no duplicate
`payload` copy). All query functions take an explicit `{ companyId, bookId }`
scope and filter every SQL statement by both `company_id` and `book_id`.
Reports fail closed with `E_CLI_ARGS` when a ledger spans more than one
transaction currency unless an explicit `currency` filter is supplied; amounts
and totals are exact BigInt rationals `(num, denom)` in JSON (`exact`,
`exactTotals`) and deterministically formatted in HTML/CSV (accounting
parentheses in HTML/JSON display, plain signed decimals in CSV). CSV cells
neutralize spreadsheet formula prefixes (`=`, `+`, `-`, `@`, tab, CR) for
non-numeric text. Row/transaction ceilings are configurable via
`SURE_ACCOUNTING_REPORT_MAX_TRANSACTIONS` and `SURE_ACCOUNTING_REPORT_MAX_ROWS`
(defaults 50000/200000).

## Output formats and CLI

```sh
sure-accounting report trial-balance --as-of 2026-12-31 --comparative --currency USD --format html --out ./trial-balance.html
sure-accounting report gl-detail --from 2026-01-01 --to 2026-12-31 --currency USD --format csv --out ./gl.csv
sure-accounting report balance-sheet --as-of 2026-12-31 --comparative --currency USD --format json --out ./balance-sheet.json
```

`--format html` emits a standalone point-accurate `@page` document ready for
browser print-to-PDF or a host spooler. `json` emits a deterministic
`sure-accounting-report/1` envelope with columns, display rows, exact totals,
guards and the typed payload. `csv` emits deterministic RFC 4180 rows for the
table.

## Verification and performance

```sh
npm run build
node --test packages/reports/test/*.test.mjs
npm run bench:reports
```

- Golden snapshots for all eleven reports (exact HTML/JSON/CSV bytes) live in
  `test/goldens/`; fixtures live in `test/fixtures/` and are regenerated with
  `node packages/reports/scripts/update-goldens.mjs` only on intentional
  layout/format changes.
- Real GL integration tests exercise SQLite, Turso and PostgreSQL, tenant/book
  scoping, multi-currency filtering, multi-sheet GL detail pagination, live WORM
  certificate verification and tamper detection; Phase 6B subledger tests cover
  aging/vendor-tax/budget-variance on all three engines, guard tampering,
  missing-budget/schema fail-closed paths and mixed-currency behavior.
- `npm run bench:reports` enforces a 5-run median **`< 10 ms`** deterministically
  for 100-row Trial Balance and 100-row GL Detail renders.
- The package is imported lazily by the CLI `report` command and HTTP report
  routes; default `doctor`/`init`/`serve` boot never loads sure-document,
  sure-factor or sure-ui.
