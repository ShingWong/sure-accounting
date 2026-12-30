<!-- SPDX-License-Identifier: MIT -->
# Sample Chart of Accounts Catalog (`catalog/coa/`)

**Status:** Populated — 9 clean-room MIT templates verified on SQLite,
Turso and PostgreSQL.

All templates in this directory are authored clean-room under the **MIT
license** (`$comment: "SPDX-License-Identifier: MIT"` in every JSON file, never
copied from GPL sources or `.gnucash-xea` assets). Each template carries its
`id`, display name, description, optional base `currency`, and an `accounts[]`
array with `code`, `name`, `accountType` (ROOT/ASSET/BANK/CASH/RECEIVABLE/
LIABILITY/CREDIT/PAYABLE/EQUITY/INCOME/EXPENSE/TRADING), optional `parentCode`
hierarchy, `normalBalance`, `placeholder`, `hidden`, and `description`.
Templates are validated by `packages/host-node/src/coa.ts` and bootstrapped
atomically/idempotently via `sure-accounting coa apply <id>` (alias `coa seed`)
on any supported engine.

Templates:
1. `us-small-business-gaap.json` — Standard US small business (GAAP)
2. `us-saas-tech.json` — Software / SaaS recurring revenue & deferred revenue
3. `us-retail-inventory.json` — Retail / COGS / Inventory
4. `us-nonprofit-501c3.json` — Non-profit fund accounting starter
5. `us-freelancer-sole-prop.json` — Independent consultant / Schedule C
6. `personal-common.json` — Personal / household double-entry accounts
7. `holding-multi-entity.json` — Holding company + intercompany due-to/due-from
8. `us-premium-finance-gaap.json` — US premium finance servicing (GAAP)
9. `us-payment-settlement-gaap.json` — US payment and settlement (GAAP)
