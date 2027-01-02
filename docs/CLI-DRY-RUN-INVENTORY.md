# SPDX-License-Identifier: MIT
# CLI Dry-Run Side-Effect Inventory (Stage D0 Audit)

This inventory is audited from handler/host-node source code and synchronized
with `Object.keys(COMMAND_SCHEMA)` (118 entries) and
`packages/cli/src/dry-run-inventory.ts` by the Stage D0 contract test.
It is the Stage D0 planning baseline only; universal CLI flag wiring is D1.

## Explicit Audit Notes

- `company.create`: DB transaction writing companies/books/commodities/memberships; no filesystem/network sink once auth validation passes; `rollback_tx`.
- `branding.logo`: reads bounded local SVG/base64 input, writes branding row/logo bytes in DB; classify `rollback_tx` in D1 after sink review; D0 inventory records DB write only.
- `demo.create/reset/remove`: synthetic dataset bulk mutate/delete; classified `plan_only` `suppressed_exec` because multi-table demo reset/remove must not run unbounded writes.
- `scheduled.run`: idempotent scheduled posting inside one transaction; `rollback_tx` with transaction/split/audit proofs in D1.
- `period.year-end-close`: closes year-end and posts closing transaction; `rollback_tx` only if closing posting is single transaction; D1 must verify.
- `worm.*`: WORM status is read-only; sync/verify/export/backup/restore touch S3/keys/backups and are `plan_only` (estimated; suppressed_exec for sync/restore/backup).
- `ai.*`: external LLM/brain or mail I/O; `plan_only` estimated; `ai.proposals` is read_noop; `ai.checklist` pure_plan.
- `gnucash.import/export`: read/write GnuCash files; `plan_only` deterministic with zero-file `E_DB_NOT_FOUND` guard for missing DB.
- `quickbooks.import/export`: read/write QuickBooks IIF/CSV/ZIP exports; `plan_only` deterministic with zero-file `E_DB_NOT_FOUND` guard and no audit or export writes on dry-run.
- `invoice.email`: SMTP/WORM email side effects; `plan_only` estimated `pure_plan` via shared `planEmailInvoice`; injected real/throwing transports are never reached.
- `db.migrate`: DDL and possible DB file creation; `plan_only` estimated `pure_plan` via `renderSchema`/`schemaStatus` read-only planning.

## sure-accounting Inventory (118 commands)

| Command | dryRunMode | planPrecision | planMechanism | declaredSideEffects |
|---|---|---|---|---|
| `account.add` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `account.archive` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `account.list` | read_noop | — | — | db.read |
| `account.tree` | read_noop | — | — | db.read |
| `account.update` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `ai.anomalies` | plan_only | estimated | suppressed_exec | llm.call, db.write |
| `ai.approve` | rollback_tx | — | — | db.write, audit.write |
| `ai.categorize` | plan_only | estimated | suppressed_exec | llm.call, db.write |
| `ai.checklist` | plan_only | estimated | pure_plan | db.read |
| `ai.ingest` | plan_only | estimated | suppressed_exec | filesystem.read, llm.call, db.write, worm.archive |
| `ai.mail.ingest` | plan_only | estimated | suppressed_exec | filesystem.read, mail.read, llm.call, db.write |
| `ai.proposals` | read_noop | — | — | db.read |
| `ai.qa` | plan_only | estimated | suppressed_exec | llm.call, http.call |
| `ai.reject` | rollback_tx | — | — | db.write, audit.write |
| `bank.import` | plan_only | deterministic | pure_plan | filesystem.read, db.write |
| `bank.match` | rollback_tx | — | — | db.write, audit.write |
| `bank.reconcile` | rollback_tx | — | — | db.write, audit.write |
| `bank.rule.add` | rollback_tx | — | — | db.write, audit.write |
| `bank.rule.list` | read_noop | — | — | db.read |
| `bank.session.complete` | rollback_tx | — | — | db.write, audit.write |
| `bank.session.start` | rollback_tx | — | — | db.write, audit.write |
| `bank.statement.get` | read_noop | — | — | db.read |
| `bank.statement.list` | read_noop | — | — | db.read |
| `bill.approve` | rollback_tx | — | — | db.write, audit.write |
| `bill.create` | rollback_tx | — | — | db.write, audit.write |
| `bill.list` | read_noop | — | — | db.read |
| `bill.post` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `bill.update` | rollback_tx | — | — | db.write, audit.write |
| `bill.void` | rollback_tx | — | — | db.write, audit.write |
| `branding.clear-logo` | rollback_tx | — | — | db.write, audit.write |
| `branding.logo` | rollback_tx | — | — | db.write, audit.write, filesystem.read |
| `branding.set` | rollback_tx | — | — | db.write, audit.write |
| `branding.show` | read_noop | — | — | db.read |
| `budget.amount.set` | rollback_tx | — | — | db.write, audit.write |
| `budget.create` | rollback_tx | — | — | db.write, audit.write |
| `budget.list` | read_noop | — | — | db.read |
| `budget.variance` | read_noop | — | — | db.read |
| `coa.apply` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `coa.list` | read_noop | — | — | db.read |
| `company.create` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `company.list` | read_noop | — | — | db.read |
| `customer.add` | rollback_tx | — | — | db.write, audit.write |
| `customer.archive` | rollback_tx | — | — | db.write, audit.write |
| `customer.list` | read_noop | — | — | db.read |
| `customer.update` | rollback_tx | — | — | db.write, audit.write |
| `db.migrate` | plan_only | estimated | pure_plan | db.ddl, filesystem.create |
| `db.status` | read_noop | — | — | db.read |
| `demo.create` | plan_only | deterministic | suppressed_exec | db.write, audit.write |
| `demo.remove` | plan_only | deterministic | suppressed_exec | db.delete, audit.write |
| `demo.reset` | plan_only | deterministic | suppressed_exec | db.delete, db.write, audit.write |
| `demo.status` | read_noop | — | — | db.read |
| `dimension.cost-center.add` | rollback_tx | — | — | db.write, audit.write |
| `dimension.cost-center.list` | read_noop | — | — | db.read |
| `dimension.job.add` | rollback_tx | — | — | db.write, audit.write |
| `dimension.job.list` | read_noop | — | — | db.read |
| `dimension.tag` | rollback_tx | — | — | db.write, audit.write |
| `doctor` | read_noop | — | — | db.read, schema.check |
| `fx.consolidation` | read_noop | — | — | db.read |
| `fx.rate.get` | read_noop | — | — | db.read |
| `fx.rate.set` | rollback_tx | — | — | db.write, audit.write |
| `fx.realized` | rollback_tx | — | — | db.write, audit.write |
| `fx.revalue` | rollback_tx | — | — | db.write, audit.write |
| `gnucash.export` | plan_only | deterministic | pure_plan | filesystem.write, filesystem.read |
| `gnucash.import` | plan_only | deterministic | pure_plan | filesystem.read, db.write, transactions.import |
| `help.schema` | read_noop | — | — | — |
| `init` | plan_only | estimated | pure_plan | db.ddl, db.write, filesystem.create |
| `invoice.approve` | rollback_tx | — | — | db.write, audit.write |
| `invoice.create` | rollback_tx | — | — | db.write, audit.write |
| `invoice.email` | plan_only | estimated | pure_plan | mail.smtp, worm.archive, audit.write |
| `invoice.get` | read_noop | — | — | db.read |
| `invoice.list` | read_noop | — | — | db.read |
| `invoice.post` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `invoice.update` | rollback_tx | — | — | db.write, audit.write |
| `invoice.void` | rollback_tx | — | — | db.write, audit.write |
| `journal.approve` | rollback_tx | — | — | db.write, audit.write |
| `journal.draft` | rollback_tx | — | — | db.write, audit.write |
| `journal.get` | read_noop | — | — | db.read |
| `journal.list` | read_noop | — | — | db.read |
| `journal.post` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `journal.reverse` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `journal.update` | rollback_tx | — | — | db.write, audit.write |
| `journal.void` | rollback_tx | — | — | db.write, audit.write |
| `payment-batch.approve` | rollback_tx | — | — | db.write, audit.write |
| `payment-batch.create` | rollback_tx | — | — | db.write, audit.write |
| `payment-batch.get` | read_noop | — | — | db.read |
| `payment-batch.list` | read_noop | — | — | db.read |
| `payment-batch.post` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `payment.apply` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `payment.list` | read_noop | — | — | db.read |
| `period.close` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `period.hard-close` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `period.list` | read_noop | — | — | db.read |
| `period.open` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `period.soft-close` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `period.year-end-close` | rollback_tx | — | — | db.write, audit.write, worm.archive |
| `quickbooks.export` | plan_only | deterministic | pure_plan | filesystem.write, filesystem.read |
| `quickbooks.import` | plan_only | deterministic | pure_plan | filesystem.read, db.write, transactions.import |
| `register` | read_noop | — | — | db.read |
| `report` | plan_only | deterministic | pure_plan | filesystem.write, documents.render |
| `scheduled.create` | rollback_tx | — | — | db.write, audit.write |
| `scheduled.list` | read_noop | — | — | db.read |
| `scheduled.pause` | rollback_tx | — | — | db.write, audit.write |
| `scheduled.resume` | rollback_tx | — | — | db.write, audit.write |
| `scheduled.run` | rollback_tx | — | — | db.write, audit.write |
| `scheduled.runs` | read_noop | — | — | db.read |
| `serve` | preflight | — | — | http.listen, db.read, schema.check |
| `trial-balance` | read_noop | — | — | db.read |
| `vendor.add` | rollback_tx | — | — | db.write, audit.write |
| `vendor.archive` | rollback_tx | — | — | db.write, audit.write |
| `vendor.list` | read_noop | — | — | db.read |
| `vendor.update` | rollback_tx | — | — | db.write, audit.write |
| `worm.backup` | plan_only | estimated | suppressed_exec | filesystem.write, s3.write, worm.backup |
| `worm.export-proof` | plan_only | estimated | pure_plan | s3.read, filesystem.write |
| `worm.keygen-backup` | plan_only | deterministic | pure_plan | filesystem.write, key.generate |
| `worm.restore` | plan_only | estimated | suppressed_exec | db.write, filesystem.read, worm.restore |
| `worm.status` | read_noop | — | — | db.read |
| `worm.sync` | plan_only | estimated | suppressed_exec | worm.archive, s3.write, db.write |
| `worm.verify` | plan_only | estimated | pure_plan | s3.read, worm.verify |

## sure-premium-finance Read-Only Audit (~20 command routes)

| Command | dryRunMode | planPrecision | planMechanism | declaredSideEffects |
|---|---|---|---|---|
| `preview` | preflight | — | — | http.listen, filesystem.read |
| `schema apply` | plan_only | estimated | pure_plan | db.ddl, db.write |
| `demo seed` | plan_only | deterministic | suppressed_exec | db.write, audit.write |
| `quote calc` | read_noop | — | — | — |
| `reconcile` | read_noop | — | — | — |
| `quote create` | plan_only | deterministic | pure_plan | db.write, audit.write |
| `contract create/convert/submit/fund/cancel/payoff` | plan_only | estimated | pure_plan | db.write, audit.write, worm.archive |
| `contract get/list` | read_noop | — | — | — |
| `payment post/reverse` | plan_only | deterministic | pure_plan | db.write, audit.write, worm.archive |
| `disbursement list` | read_noop | — | — | — |
| `disbursement approve/pay/void` | plan_only | deterministic | pure_plan | db.write, audit.write, worm.archive, external.payment |
| `notice issue/render` | plan_only | estimated | pure_plan | db.write, documents.render, filesystem.write |
| `report` | read_noop | — | — | documents.render |
| `pii rotate` | plan_only | estimated | pure_plan | db.write, filesystem.write, key.rotate |
| `retention redact` | plan_only | estimated | pure_plan | db.write, audit.write |
| `license/help/version` | read_noop | — | — | — |

Stage D0 performs **zero** edits to `sure-premium-finance` (read-only audit only).
