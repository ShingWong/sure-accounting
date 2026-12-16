<!-- SPDX-License-Identifier: MIT -->
# @shing.wong/sure-accounting-reports

**Status:** Phase 6A implemented and verified (2026-12-15).

Deterministic, print-ready financial reports built on
`@shing.wong/sure-document@^0.2.2` and `sure-factor` document-part definitions.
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
| `worm-certificate` | WORM provenance verification certificate with chain genesis/root/head, per-entry hashes, hybrid signature algorithms and S3 Object Lock retention receipts; fails closed when chain links, signatures, statuses or verification fail. |

## Declarative layout + document parts

- `catalog/components/*.yaml` holds the seven `sure-factor` document parts
  (`family`, `data.projection`, `print`, `guards`, `fixture`, `sure_ui`).
- `scripts/generate-parts.mjs` loads each YAML, runs
  `validateDocumentPart` / `unpublishedBlocks` / `generateReportModule` from
  `@shing.wong/sure-factor`, and writes the generated contract modules to the
  gitignored `src/generated/` directory during `npm run build`. Generated files
  are never hand-edited.
- `src/views.ts` consumes the generated `GUARDS` as the guard source of truth
  and builds a flow-mode `sure-document` layout per report (letter portrait or
  landscape, running headers/footers, `Page N of M`, sheet furniture and a
  flowing table with repeated headers).
- `src/format.ts` wraps sure-document's `@page` output in a standalone HTML
  shell using `@shing.wong/sure-ui/compose` CSS (no custom markup controls) and
  implements exact BigInt decimal formatting, CSV escaping and guard scaling.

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

Exact rationals are converted to a common integer scale for guard numbers; if
the common scale would exceed JavaScript's exact safe-integer range, rendering
fails closed with `E_REPORT_NUMERIC` instead of silently rounding. A failed
guard throws `ReportError` with code `E_REPORT_GUARD`, `guardCode: "E_GUARD"`
and `details.guard: "E_GUARD"`. The underlying `sure-document` error code is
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
console.log(artifact.html, artifact.json, artifact.csv, artifact.sheets, artifact.guards);
```

`renderReportPayload(payload, { format })` is pure and synchronous for
fixtures and benchmarks. All query functions take an explicit
`{ companyId, bookId }` scope and filter every SQL statement by both
`company_id` and `book_id`. Reports fail closed with `E_CLI_ARGS` when a
ledger spans more than one transaction currency unless an explicit `currency`
filter is supplied; amounts and totals are exact BigInt rationals `(num, denom)`
in JSON (`exact`, `exactTotals`, `payload`) and deterministically formatted in
HTML/CSV (accounting parentheses in HTML/JSON display, plain signed decimals in
CSV).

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

- Golden snapshots for all seven reports (exact HTML/JSON/CSV bytes) live in
  `test/goldens/`; fixtures live in `test/fixtures/` and are regenerated with
  `node packages/reports/scripts/update-goldens.mjs` only on intentional
  layout/format changes.
- Real GL integration tests exercise SQLite, Turso and PostgreSQL, tenant/book
  scoping, multi-currency filtering, multi-sheet GL detail pagination, live WORM
  certificate verification and tamper detection.
- `npm run bench:reports` enforces a 5-run median **`< 10 ms`** deterministically
  for 100-row Trial Balance and 100-row GL Detail renders.
- The package is imported lazily by the CLI `report` command and HTTP report
  routes; default `doctor`/`init`/`serve` boot never loads sure-document,
  sure-factor or sure-ui.
