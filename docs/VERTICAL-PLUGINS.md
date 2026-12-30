<!-- SPDX-License-Identifier: MIT -->

# Connecting External Vertical Modules (`sure-accounting` Plugin Platform)

`sure-accounting` provides a universal, vertical-agnostic plugin platform so external domain applications (manufacturing, legal billing, medical billing, e-commerce, rental management, specialty finance, and similar verticals) can integrate cleanly with `sure-accounting` without forking the MIT accounting kernel.

**Guiding Principle:** *`sure-accounting` owns accounting integrity (exact-rational double-entry GL, periods, RBAC/MFA/SoD, WORM provenance, and backup compatibility); external verticals own domain workflows.*

The MIT `sure-accounting` kernel never hardcodes vertical-specific exceptions and never lists external vertical packages in `package.json`, `optionalDependencies`, or `package-lock.json`.

---

## 1. Choose an Integration Mode (Mode A vs. Mode B)

Every vertical built against `@shing.wong/sure-accounting-model/plugin` can run in **Mode A (Embedded)**, **Mode B (Standalone / Sidecar)**, or **both** using the same manifest and domain tables:

| Dimension | Mode A — Build-Time Embedded | Mode B — Standalone / Sidecar |
| --- | --- | --- |
| **Deployment** | Compiled into a combined `sure-accounting` build / Node SEA via `SURE_ACCOUNTING_VERTICALS` | Separate process booted via `startStandaloneVerticalHost()` (`@shing.wong/sure-accounting-host-node/vertical-standalone`) |
| **Database & Consistency** | Shared database; **single-transaction atomic rollback** across vertical tables + GL + WORM via `ExecutionContext` (`ctx.tx`) | Separate vertical DB; **durable eventual consistency** via `vertical_accounting_outbox` + `HttpAccountingAdapter` + `POST/GET /api/v1/service-journals` + event-level reconciliation |
| **Host Binary Requirements** | Combined build includes the vertical (Flag-ON) | Works against an unmodified **Flag-OFF pure-MIT `sure-accounting`** server |
| **Authentication & UI** | Shared `sure-accounting` sessions, `Settings → Modules` / `Users & Roles`, workbench nav groups, and `portalShell` | Asymmetric Ed25519 Delegated SSO (`POST /api/auth/sso-code` → `sso-redeem` → `sso-exchange`) with `strict` live `sso-check` and `standard` signed `sso-revoke` push |
| **Licensing** | Combined distribution carries the combined license obligations (MIT kernel + vertical license; AGPL §13 `/legal/license` footer auto-injected when copyleft) | Standalone vertical carries its own license alongside the MIT host SDK notice |
| **Flag-OFF Impact** | **0 bytes** in `ui/dist/app.js`, `app.metafile.json`, `sea.metafile.json`, and SEA binary when unset | **0 vertical code** compiled into `sure-accounting` |

---

## 2. Authoring a `SureVerticalManifest v1`

Import the manifest types and validators from `@shing.wong/sure-accounting-model/plugin` (MIT, zero runtime dependencies).

### 2.1 Required Manifest Contract

```ts
// my-vertical/index.ts
import type { TableSpec } from "@shing.wong/sure-accounting-model";
import type { SureVerticalManifest } from "@shing.wong/sure-accounting-model/plugin";

const itemsTable: TableSpec = {
  name: "acme_items",
  module: "acme" as never,
  description: "Domain items owned by the acme vertical.",
  columns: [
    { name: "id", type: "text", primaryKey: true },
    { name: "company_id", type: "text" },
    { name: "branch_id", type: "text" },
    { name: "label", type: "text" },
    { name: "version", type: "integer", default: 1 },
  ],
  indexes: [{ columns: ["company_id", "branch_id"] }],
};

export const manifest: SureVerticalManifest = {
  compatibility: {
    manifestVersion: 1,
    minHostApiVersion: "1.0.0",
    maxHostApiVersion: "1.9.9",
    requiredCapabilities: ["ledger.post", "ledger.read", "audit.append"],
    optionalCapabilities: ["documents.render", "vault.seal", "inventory.port"],
  },
  id: "acme",                                // ^[a-z][a-z0-9-]{1,31}$ (not a reserved core/optional module ID)
  packageName: "@example/sure-acme",
  version: "1.0.0",
  commitSha: "0123456",                      // optional build provenance
  sourceUrl: "https://github.com/example/sure-acme",
  license: "MIT",                            // SPDX expression (e.g. "AGPL-3.0-or-later OR LicenseRef-Commercial")
  schemaVersion: 1,                          // positive integer; increment with ordered `migrations`
  displayName: "Acme Operations",
  tablePrefix: "acme_",                      // ^[a-z][a-z0-9]{1,11}_$ (cannot collide with core/optional prefixes)
  requiredCoreModules: ["auth", "subledgers"],
  tables: [itemsTable],
  migrations: [],                            // ordered steps for v1 -> v2 -> ...
  rbac: {
    actions: [
      "acme:item:read",                      // MUST match ^${id}:[a-z0-9_]+(:[a-z0-9_]+)?$ (no wildcards)
      "acme:item:write",
      "acme:report:read",
    ],
    roles: [
      {
        id: "acme_admin",                    // MUST start with tablePrefix; cannot collide with core roles
        audience: "internal",                // "internal" | "portal"
        actions: ["acme:item:read", "acme:item:write", "acme:report:read"],
        unscopedInternal: true,              // internal admins bypass row-scope filters
        sodPairs: [],
        mfaStepUpActions: ["acme:item:write"],
      },
      {
        id: "acme_partner",
        audience: "portal",                  // portal-only users see portalShell (zero core accounting nav)
        actions: ["acme:item:read", "acme:report:read"],
        unscopedInternal: false,             // MUST match assignment-level user_role_scopes (F2)
      },
    ],
    userScopeFields: [
      { key: "branch_id", label: "Branch", required: true },
    ],
  },
  routes: {
    apiPrefix: "/api/v/acme",                // MUST equal `/api/v/${id}`
    publicPrefix: "/public/acme",            // optional; MUST equal `/public/${id}`
    publicRoutes: [
      {
        method: "POST",
        path: "/contact",
        maxBodyBytes: 4096,
        contentTypes: ["application/json"],
        rateLimit: { max: 5, windowMs: 60_000 },
        antiSpam: true,
      },
    ],
  },
  reports: [
    {
      type: "acme-summary",
      title: "Acme Summary",
      description: "Domain summary report.",
      formats: ["json", "html", "csv"],
      portalAllowed: true,
    },
  ],
  coaTemplates: [],
  demoContributor: {
    id: "acme-demo",
    reservedCompanyIds: ["example-acme"],
  },
  uiEntry: "./ui.ts",                        // optional UI mount module (validated inside trusted roots)
  checkDisableBlockers: async (driver, scope) => {
    const db = driver as { query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]> };
    const rows = await db.query("SELECT company_id FROM acme_items");
    return rows.some((row) => String(row.company_id) === scope.companyId)
      ? "active acme items exist"
      : null;
  },
  createRoutes(ports) {
    return {
      "POST /items": {
        ssoMode: "strict",                   // Mode B: live POST /api/auth/sso-check (fails closed 503 on outage)
        action: "acme:item:write",
        requireMfa: true,
        handler: async (reqCtx: any) => {
          await ports.authorize(reqCtx, {
            action: "acme:item:write",
            resourceScope: { branch_id: reqCtx.body.branchId },
          });
          // Inside reqCtx.executionContext (atomic single DB transaction):
          // write to acme_items and post GL via ports.ledgerPost (Mode A)
          // or enqueue via ports.enqueueOutboxJournal (Mode B).
          return { status: 201, data: { ok: true } };
        },
      },
      "GET /items": {
        ssoMode: "standard",                 // Mode B: signed push revocation + <= 60s fallback check
        action: "acme:item:read",
        handler: async (reqCtx: any) => {
          await ports.authorize(reqCtx, {
            action: "acme:item:read",
            resourceScope: { branch_id: reqCtx.query.branch_id },
          });
          return { status: 200, data: { items: [] } };
        },
      },
    };
  },
  createPublicRoutes(ports) {
    return {
      "POST /contact": async (reqCtx: any) => {
        await reqCtx.audit({
          eventType: "acme.public.contact",
          summary: { path: reqCtx.subPath, payload: reqCtx.body }, // automatically PII-redacted
        });
        return { status: 200, data: { accepted: true } };
      },
    };
  },
};

export default manifest;
```

### 2.2 Fail-Closed Boot & Collision Rules

Both `scripts/build-flags.mjs` (at build time) and `loadVerticalRegistry()` (at host boot) execute:
- `validateVerticalManifest(manifest)` — enforces schema version, `id`, `tablePrefix` (blocking reserved prefixes such as `payroll_`, `inventory_`, `project_`, `company_`, `user_`, `vertical_`, `sure_`, `worm_`, `audit_`, `invoice_`, `bill_`, `vendor_`, `customer_`, `sales_`, `accounting_`, `metadata_`, `scheduled_`, `ai_`, `cost_`, `payment_`, `tax_`), all table names in `tables` and `migrations[].tables`/`addColumns`, explicit action names (no wildcards), and role prefixes (blocking core accounting role IDs).
- `assertHostCompatibility(manifest)` — verifies `manifestVersion === 1`, `HOST_VERTICAL_API_VERSION` (`1.1.0`) within `[minHostApiVersion, maxHostApiVersion]`, and every entry in `requiredCapabilities` is supported.
- `assertNoVerticalCollisions(manifests)` — rejects duplicate `id`, `tablePrefix`, `apiPrefix`, `publicPrefix`, role IDs, action IDs, report types, or reserved demo company IDs across compiled verticals.

### 2.3 Declared Capability Ports (`VerticalCapability`)

At runtime, the host constructs a **frozen, least-privilege port object** containing **only** the capabilities declared in `requiredCapabilities` plus any supported `optionalCapabilities`. Undeclared capabilities are `undefined` (and `requireCapability(ports, cap)` throws `403 E_CAPABILITY_DENIED`). Verticals never receive a raw root `StoreDriver` or internal `AccountingAuth` handle.

*(Security note: narrow capability ports enforce clean API boundaries and least-privilege wiring, not a JavaScript process sandbox; Mode A embedded plugins are trusted executable code vetted at build/provision time.)*

| Capability | Port Property | Purpose |
| --- | --- | --- |
| `ledger.post` | `ports.ledgerPost.postJournalInTransaction(ctx, input)` | Atomic GL posting inside `ctx.tx` with `core.wasm` zero-sum balance, open-period check, `F4` dual uniqueness, `metadata_slots`, and strict-WORM rollback |
| `ledger.read` | `ports.ledgerRead.{listAccounts,getAccountByCode,getTrialBalance}` | Company/book-scoped account & trial-balance queries (transaction-aware in Mode A) |
| `trust.assert` | `ports.trustAssert.assertTrustAccountSegregation(ctx, input)` | Verifies trust/escrow account classification and minimum balance inside `ctx.tx` |
| `subledger.invoice` | `ports.subledgerInvoice.createInvoiceInTransaction(ctx, input)` | Delegates to host `createInvoiceInTransaction` (draft SoD preserved) |
| `subledger.bill` | `ports.subledgerBill.createBillInTransaction(ctx, input)` | Delegates to host subledger bill creation inside `ctx.tx` |
| `subledger.job` | `ports.subledgerJob.createJobInTransaction(ctx, input)` | Delegates to host `createJobInTransaction` inside `ctx.tx` |
| `subledger.payment` | `ports.subledgerPayment.{allocatePayment,reversePaymentAllocation,createCreditNoteInTransaction,getCustomerOpenBalance,listOpenInvoicesForCustomer}` | Scope-bound, transaction-pinned AR allocation/reversal/credit-note and customer-balance reads with portal customer isolation |
| `subledger.bank` | `ports.subledgerBank.{listUnmatchedBankLines,getBankLine,matchBankLineToJournal}` | Scope-bound unmatched bank-line reads and atomic journal matching with explicit variance/audit recording |
| `documents.render` | `ports.documentsRender.renderDocument(input)` | Safe HTML/PDF rendering via `@shing.wong/sure-document` |
| `vault.seal` | `ports.vaultSeal.{encrypt,decrypt,seal,unseal}` | `v2:<keyId>` AES-256-GCM PII sealing/unsealing with key rotation |
| `audit.append` | `ports.auditAppend.append(ctx, input)` | Company-scoped hash-chained `audit_events` + optional WORM append inside `ctx.tx` |
| `demo.contribute` | `ports.demoContribute` | Reserved demo-company contributor hook |
| `inventory.port` | `ports.inventoryPort` | Nullable (`null` when optional `inventory` module is Flag-OFF or disabled for company) |
| `payroll.port` | `ports.payrollPort` | Nullable (`null` when optional `payroll` module is Flag-OFF or disabled for company) |
| `projects.port` | `ports.projectsPort` | Nullable (`null` when optional `projects` module is Flag-OFF or disabled for company) |

---

## 3. Mode A — Build-Time Embedded Integration

### 3.1 Provisioning & Environment Flags (Never Edit `package.json` / `package-lock.json`)

External verticals are enabled strictly via build-time environment variables (or gitignored `.env.local`) so a clean Flag-OFF checkout remains 100% MIT with zero external dependencies:

- **`SURE_ACCOUNTING_VERTICALS`** — comma-separated local paths (within trusted roots) or externally provisioned npm package specifiers (strict npm package name regex; URLs/git specifiers are rejected).
- **`SURE_ACCOUNTING_VERTICAL_ROOTS`** — colon-separated allowlist of trusted parent directories for local vertical paths (defaults strictly to `resolve(REPO_ROOT, "..")`). Both the vertical directory and its resolved backend/UI entry files are verified with `fs.realpathSync` against trusted roots; symlinks or `exports` escaping trusted roots fail closed with `E_VERTICAL_UNTRUSTED_PATH`.
- **`SURE_ACCOUNTING_VERTICAL_DEMOS`** — optional comma-separated vertical IDs (or `*`) to enable vertical demo contributors (requires `SURE_ACCOUNTING_VERTICALS`).

**Build and package a Flag-ON combined binary (local sibling checkout example):**

```bash
# 1. Build with an external vertical located in a sibling directory
SURE_ACCOUNTING_VERTICALS=../my-vertical \
  npm run build

# 2. Verify Flag-ON combined SEA packaging & license output
SURE_ACCOUNTING_VERTICALS=../my-vertical \
  npm run package:sea -- --out /tmp/sure-accounting-combined
/tmp/sure-accounting-combined --license
rm -f /tmp/sure-accounting-combined
```

For an npm package provisioned outside `package.json`/`package-lock.json` (e.g., `npm install --no-save @example/sure-acme` in a clean build container), pass `SURE_ACCOUNTING_VERTICALS=@example/sure-acme`.

**Restore a pure-MIT Flag-OFF build:**

```bash
env -u SURE_ACCOUNTING_INVENTORY -u SURE_ACCOUNTING_PAYROLL \
  -u SURE_ACCOUNTING_PROJECTS -u SURE_ACCOUNTING_ENTERPRISE_DEMO \
  -u SURE_ACCOUNTING_VERTICALS -u SURE_ACCOUNTING_VERTICAL_DEMOS \
  npm run build
```

When Flag-OFF, `scripts/build-flags.mjs` generates empty stubs in `packages/host-node/src/generated/vertical-registry.ts` and `ui/src/generated/vertical-ui.ts`, and removes `vertical-modules/`. Both `ui/scripts/build.mjs` and `scripts/package-sea.mjs` enforce **0 external vertical inputs** in `app.metafile.json` and `sea.metafile.json` and **0 sentinel strings** in the final artifacts.

### 3.2 Enabling a Vertical for a Company

All verticals default to **OFF** for every company — even in a Flag-ON binary. An authorized `company_owner` or `system_admin` enables or disables verticals per company via `PATCH /api/companies/:companyId/modules`:

```json
{
  "verticals": {
    "acme": true
  }
}
```

- **Non-destructive merge:** updating core optional flags or one vertical never wipes stored `verticals.<otherId>` flags for uncompiled verticals.
- **Fail-closed disable:** setting `"acme": false` invokes `manifest.checkDisableBlockers(driver, { companyId, bookId })`. Returning a non-null reason blocks disablement with `409 E_MODULE_DEPENDENCY_BLOCKED`.

### 3.3 Mode A Single-Transaction Atomicity

Every Mode A request to `/api/v/:verticalId/*` executes inside a single host-managed `ExecutionContext` transaction (`reqCtx.executionContext`, `reqCtx.tx`). When a vertical route writes to its own `<prefix>_*` tables using `reqCtx.tx` and posts to the GL via `ports.ledgerPost.postJournalInTransaction(reqCtx.executionContext, ...)`, any subsequent domain error or strict-WORM failure rolls back **both** the vertical tables and the GL/WORM writes atomically.

---

## 4. Mode B — Standalone Service + Sidecar GL + Ed25519 Delegated SSO

Mode B lets a vertical run as an independent Node.js service (with its own database and release cadence) connected to a **Flag-OFF or Flag-ON `sure-accounting`** server over authenticated HTTP.

### 4.1 Step 1 — Provision a Non-Interactive Service Principal on `sure-accounting`

Create a company-scoped service principal authorized for your `verticalId` (requires `company_owner` or `system_admin` with `user:manage` + MFA step-up + CSRF):

```http
POST /api/service-principals
Content-Type: application/json
X-CSRF-Token: <csrf>

{
  "name": "acme-sidecar",
  "allowedVerticalIds": ["acme"],
  "expiresAt": "2027-12-31T23:59:59.000Z"
}
```

Store the one-time returned token (`sa_sp_<keyId>.<secret>`) in your vertical's secret store (only a salted scrypt hash is stored in `service_principals`). Lifecycle endpoints:
- `GET /api/service-principals` — list principals (never returns hashes/secrets).
- `POST /api/service-principals/:id/rotate` — rotate secret immediately (invalidates previous secret; writes `service_principal.rotated` audit event).
- `POST /api/service-principals/:id/revoke` — revoke immediately (writes `service_principal.revoked` audit event).

**Security boundary:** `gl:service_post` and `gl:service_read` can **never** be granted to interactive human users, and `/api/v1/service-journals*`, `/api/auth/sso-redeem`, and `/api/auth/sso-check` reject interactive session cookies with `403 E_AUTH_DENIED`.

### 4.2 Step 2 — Canonical Posting Identity, `POST/GET /api/v1/service-journals` & Outbox

#### Canonical 6-Field Posting Identity (`F4` + Detail B)
Every posting carries `{ companyId, bookId, verticalId, sourceEventId, idempotencyKey, payloadSha256 }`:
- `computeServiceJournalPayloadSha256(input)` (exported from `@shing.wong/sure-accounting-model/plugin`) normalizes every split rational via `normalizeRational()` (`"1/2"`, `"2/4"`, and `"0.50"` hash identically), preserves distinct split line groupings (never merges two lines hitting the same account), and sorts splits deterministically by `(accountCode, direction, BigInt(num), BigInt(denom), memo)`.
- Both `vertical_accounting_outbox` and `service_journal_postings` enforce **dual uniqueness (`F4`)**:
  1. `UNIQUE (company_id, book_id, idempotency_key)`
  2. `UNIQUE (company_id, book_id, vertical_id, source_event_id)`
- Exact replay `(idempotencyKey, sourceEventId, payloadSha256)` returns `200 { replayed: true }` with zero duplicate GL rows.
- Reusing `idempotencyKey` with a different payload, OR posting the same `(verticalId, sourceEventId)` under a different `idempotencyKey`, fails closed with **`409 E_CONFLICT`**.

#### Direct Service-Principal GL Endpoints
```http
POST /api/v1/service-journals
Authorization: Bearer sa_sp_<keyId>.<secret>
Content-Type: application/json

{
  "companyId": "co-1",
  "bookId": "book-1",
  "verticalId": "acme",
  "sourceEventId": "evt-2026-0001",
  "idempotencyKey": "acme:evt-2026-0001:post",
  "entryDate": "2026-12-28",
  "currency": "USD",
  "description": "Acme contract origination #1001",
  "splits": [
    { "accountCode": "1200", "direction": "debit", "amount": "1500.00", "memo": "Principal" },
    { "accountCode": "1000", "direction": "credit", "amount": "1500.00", "memo": "Disbursement" }
  ]
}
```

Query status before reposting after any network timeout:
```http
GET /api/v1/service-journals/<urlEncodedIdempotencyKey>?bookId=book-1
Authorization: Bearer sa_sp_<keyId>.<secret>
```

#### Durable Transactional Outbox & Event-Level Reconciliation
Import from `@shing.wong/sure-accounting-host-node/vertical-outbox`:

```ts
import {
  enqueueOutboxJournal,
  claimOutboxBatch,
  processOutboxEntry,
  replayDeadLetterEntry,
  prunePostedOutbox,
  HttpAccountingAdapter,
  reconcileVerticalAccounting,
} from "@shing.wong/sure-accounting-host-node/vertical-outbox";
```

1. **Atomic domain + outbox write:** call `enqueueOutboxJournal(ctx, journalInput)` inside the same `ExecutionContext` transaction (`ctx.tx`) as your vertical domain mutation. Enqueue rejects root `StoreDriver` handles and rejects PII/extra fields.
2. **Lease-guarded delivery worker:** `claimOutboxBatch(driver, { workerId, leaseMs })` claims `pending`, retry-due `failed`, and expired-lease `sending` rows; `processOutboxEntry(driver, entry, adapter, { workerId })` guards every state transition with `AND status = 'sending' AND lease_owner = ?` (preventing stale-worker clobber), executes `GET /api/v1/service-journals/:idempotencyKey` **before** reposting on timeouts or reclaimed leases, moves permanent errors (`400`/`403`/`404`/`409`/`422`) straight to `dead_letter`, and requires admin + MFA (`replayDeadLetterEntry(ctx, { entryId, mfaVerified: true })`) to replay dead-letter items.
3. **1-to-1 + Trial-Balance Reconciliation:** call `reconcileVerticalAccounting({ driver, companyId, bookId, verticalId, sourceEvents, wormReceipts, controlAccounts })` to verify 1-to-1 correspondence across vertical source events, `vertical_accounting_outbox`, `service_journal_postings`/`transactions`, WORM receipts, and expected Trial Balance control-account balances.

### 4.3 Step 3 — Boot `StandaloneVerticalHost` with Ed25519 Delegated SSO

Import from `@shing.wong/sure-accounting-host-node/vertical-standalone` and `@shing.wong/sure-accounting-host-node/vertical-sso`:

```ts
import { startStandaloneVerticalHost } from "@shing.wong/sure-accounting-host-node/vertical-standalone";
import { SsoKeyRing } from "@shing.wong/sure-accounting-host-node/vertical-sso";
import { manifest } from "./index.js";

const keyring = new SsoKeyRing([
  {
    kid: "sso-2026-q4",
    publicKeyPem: process.env.SURE_SSO_PUBLIC_KEY_PEM!,
    activatedAt: "2026-10-01T00:00:00.000Z",
    retiredAt: null,
  },
]);

const host = await startStandaloneVerticalHost({
  manifest,
  engine: "sqlite",                          // or "turso" | "postgres"
  path: "./data/acme.db",
  host: "127.0.0.1",
  port: 4100,
  sso: {
    keyring,
    issuer: "sure-accounting",
    audience: "https://acme.example.com",
    ssoRedeemUrl: "https://accounting.example.com/api/auth/sso-redeem",
    ssoCheckUrl: "https://accounting.example.com/api/auth/sso-check",
    serviceToken: process.env.SURE_SERVICE_TOKEN!,
    fallbackCheckIntervalMs: 30_000,         // hard-capped <= 60_000 ms
    mfaMaxAgeSeconds: 900,
  },
  accounting: {
    baseUrl: "https://accounting.example.com",
    serviceToken: process.env.SURE_SERVICE_TOKEN!,
  },
});
```

#### Delegated SSO Browser Handoff (Zero URL Assertions)
1. Logged-in user on `sure-accounting` calls `POST /api/auth/sso-code` with `{ verticalId: "acme", audience: "https://acme.example.com" }` (CSRF + Origin verified). `sure-accounting` checks company vertical enablement, computes live active roles & per-role `F2` `roleScopes`, signs a `<= 60s` Ed25519 assertion, and returns a single-use `30s` `code`.
2. Browser submits `{ code }` via **`POST /api/auth/sso-exchange`** (`application/json` or `application/x-www-form-urlencoded` body — `GET` and query-string `code`/`assertion`/`token` are rejected with `400 E_CLI_ARGS`).
3. Standalone backend redeems `{ code, verticalId }` against `sure-accounting`'s `POST /api/auth/sso-redeem` (service-principal authenticated, atomic one-time `consumed_at` update), verifies Ed25519 signature, `activatedAt`/`retiredAt` window, `±30s` skew, `exp - iat <= 60s`, `iss`/`aud`/`verticalId`, consumes `jti` atomically in `sso_replay_cache`, and sets `HttpOnly; SameSite=Lax` standalone session + CSRF cookies.

#### `strict` vs. `standard` Revocation & Authorization Modes
- **`strict` mode (mandatory for financial/sensitive mutations & MFA step-up):** every request calls `POST /api/auth/sso-check` on `sure-accounting` validating the full `F3` authorization tuple (`sub`, `companyId`, `verticalId`, `requestedAction`, `resourceScope`, `authorizingRoles`, `unscopedRoles`, `requireMfa`, `mfaMaxAgeSeconds`, `sessionMfaVerifiedAt`). If `sure-accounting` is unreachable or returns `5xx`, the standalone host **fails closed with `503 E_AUTH_UNAVAILABLE`**.
- **`standard` mode (read/portal browsing):** configure `ssoRevocationTargets` on `sure-accounting` pointing to `https://acme.example.com/api/auth/sso-revoke`. Role revocation (`revokeRole`/`setRoles`), user lock/disable (`setUserStatus`), and logout (`logout`/`revokeUserSessions`) enqueue Ed25519-signed revocation webhooks (`X-Sure-Sso-KeyId`, `X-Sure-Sso-Timestamp`, `X-Sure-Sso-Nonce`, `X-Sure-Sso-Signature`) into `sso_revocation_outbox` with lease-guarded retry delivery (`deliverSsoRevocationBatch`). Even if push delivery is delayed, sessions refresh against `POST /api/auth/sso-check` whenever `fallbackCheckIntervalMs` (`<= 60s`) elapses, never restoring revoked roles.

---

## 5. RBAC, Multi-Role Lifecycle (`F1`), Row Scopes (`F2`) & UI `portalShell`

### 5.1 Multi-Role Semantics & Assignment-Level Scopes
- `company_memberships` stores multiple role rows per `(company_id, user_id)` via `UNIQUE (company_id, user_id, role)` with `vertical_id`, `assigned_by`, `revoked_at`, `revoked_by`.
- Revoking a role stamps `revoked_at`/`revoked_by`, deletes all `user_role_scopes` bound to that `membership_id` in the same transaction, and appends `role.revoked` to `audit_events`.
- Re-granting the same role reactivates the existing row in place (`role.reactivated`) **without restoring historical scopes** — scopes must be explicitly re-assigned.
- `user_role_scopes` binds scopes strictly to `membership_id` (`ON DELETE CASCADE`) with `UNIQUE (membership_id, scope_key, scope_value)`. Multiple values per `(membership_id, scope_key)` are supported, and scopes are **never** unioned across distinct roles (`F2`).
- Assigning `system_admin` or `company_owner` alongside a `portal` role fails closed (`400 E_CLI_ARGS`).
- Admin scope endpoints (require `user:manage`, `company_owner`/`system_admin`, MFA step-up, CSRF, and reject revoked memberships with `409 E_CONFLICT`):
  - `GET /api/users/:userId/memberships`
  - `GET /api/users/:userId/memberships/:membershipId/scopes`
  - `POST /api/users/:userId/memberships/:membershipId/scopes`
  - `DELETE /api/users/:userId/memberships/:membershipId/scopes/:scopeId`

### 5.2 UI Vertical Mount & `portalShell`

Export a UI entry module (referenced by `manifest.uiEntry` or `package.json` `exports["./ui"]`) using `@shing.wong/sure-ui` tokens and `@shing.wong/sure-factor` forms (no hand-written DOM factories):

```ts
// my-vertical/ui.ts
import { h } from "@shing.wong/sure-ui";

export const screenIds = ["vertical:acme:home"] as const;
export const screenTitle = (screen: string) => (screen === "vertical:acme:home" ? "Acme" : null);

export function navGroups(session: any) {
  if (!session?.verticals?.some((v: any) => v.id === "acme" && v.enabled)) return [];
  return [{
    id: "acme",
    label: "Acme",
    icon: "ledger",
    items: [{ screen: "vertical:acme:home", label: "Acme Workspace" }],
  }];
}

export function portalNavItems(session: any) {
  if (!session?.verticals?.some((v: any) => v.id === "acme" && v.enabled)) return [];
  return [{ screen: "vertical:acme:home", label: "Partner Portal" }];
}

export function renderScreen(screen: string) {
  if (screen !== "vertical:acme:home") return null;
  return { element: h("section", { class: "sa-screen" }, h("h2", null, "Acme Workspace")) };
}

export default { id: "acme", navGroups, portalNavItems, renderScreen };
```

When a user holds **only** `audience: "portal"` roles (`session.portalOnly === true`):
- **Server:** enforces the positive `portalOnly` allowlist (`/api/session`, `/api/auth/logout`, `/api/auth/password`, `/api/auth/change-password`, `/api/mfa/*`, `/api/auth/mfa/*`, `/api/auth/sso-code`, `/api/license`, filtered `/api/branding` returning `{ displayName, wordmark, logoSvg, accentColor }`, filtered `/api/companies` returning `{ id, slug, legalName, isDemo }`, authorized `/api/v/:verticalId/*`, and `portalAllowed: true` vertical reports). All other `/api/*` routes return `403 E_AUTH_DENIED`.
- **UI (`portalShell`):** renders **zero** core accounting nav links, hides quick-new/bottom bar/core stores, blocks hash navigation to core screens, and exposes only the vertical's portal screens, filtered branding, account security/MFA, sign-out, and `/legal/license` (when copyleft).

---

## 6. Public-Route Security Middleware (`/public/:verticalId/*`)

Both Mode A (`server.ts`) and Mode B (`StandaloneVerticalHost`) route `/public/:verticalId/*` through `@shing.wong/sure-accounting-host-node/vertical-public`:
- Only routes declared in `manifest.routes.publicRoutes` are reachable (all others return `404 E_NOT_FOUND`).
- Enforces `Content-Type` allowlist (`415`), streaming `maxBodyBytes` cap (`413`), SQL-backed atomic rate limits in `vertical_public_rate_limits` (`429 E_RATE_LIMITED` + `Retry-After`), and SQL-backed vertical-scoped nonce replay + honeypot (`_hp`/`website_hp`) checks in `vertical_public_nonces` when `antiSpam: true` (`400`/`409`).
- Never reads/trusts session cookies, never emits `Set-Cookie`, rejects cross-origin requests unless explicitly allowlisted, and emits `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and strict `Content-Security-Policy`.
- Supports parameterized `:param` segments (static routes take precedence; ambiguous parameterized collisions fail at boot), validated path traversal rejection, per-route header allowlists, exact raw-body forwarding, optional HTML response mode with validated CSP, and `ip+params` rate-limit bucketing.
- Automatically redacts emails, phone numbers, SSN/TIN patterns, 9+ digit account/routing/card sequences, and sensitive field keys via `redactPublicPayload()` before writing public `audit_events`.

---

## 7. Migrations & WORM v2 Backup/Restore Compatibility

- `applyVerticalMigrations(driver, manifests, options)` runs across SQLite, Turso, and PostgreSQL using engine-appropriate locking (SQLite pinned transaction, PostgreSQL `pg_advisory_xact_lock`, Turso committed fenced lease re-verified before commit).
- Records canonical `TableSpec` SHA-256 checksums in `vertical_schema_migrations`, fails closed on checksum drift (`E_SCHEMA_MIGRATION_CONFLICT`) or DB schema newer than installed manifest (`E_SCHEMA_INCOMPATIBLE`), and runs ordered `manifest.migrations` on upgrade.
- Vertical `TableSpec` tables may declare portable composite `foreignKeys`, `uniqueConstraints`, and dialect-aware/portable `checks`; migrations topologically order parent tables before foreign-key children.
- WORM v2 snapshots (`DatabaseSnapshotV2.verticalSchemaVersions`) include vertical tables and `vertical_schema_migrations`. Restoring a snapshot fails closed if a required vertical is not compiled or is older than the snapshot, and automatically runs `applyVerticalMigrations` when restoring an older snapshot into a newer compatible manifest.

---

## 8. Licensing & Distribution Compliance Matrix

| Distribution Mode | Governing Obligations | Verification Surface |
| --- | --- | --- |
| **1. MIT-only Kernel** (Flag-OFF) | `MIT` | 0 vertical inputs in `package.json`, `package-lock.json`, `app.metafile.json`, `sea.metafile.json`, and SEA binary; `--license` → `mit-only` |
| **2. AGPL-Enabled Combined Binary** | Combined distribution containing MIT kernel + `AGPL-3.0-or-later` vertical subject to applicable combined-distribution license obligations (MIT kernel upstream source remains MIT) | Corresponding Source URL + version/commit SHA exposed via `GET /api/license`, `GET /legal/license` (linked from UI footer per AGPL §13), and `--license` CLI; zero filesystem paths or secrets leaked |
| **3. Commercially Licensed Combined Binary** | Executed commercial agreement + MIT kernel notice | `GET /api/license`, `GET /legal/license`, `--license` → `commercial-combined` |
| **4. Standalone Vertical** (Mode B) | Vertical's own license + MIT host SDK notice | `StandaloneVerticalHost` serves `GET /api/license`, `GET /legal/license`, and AGPL §13 footer when copyleft |

---

## 9. External Module Verification Checklist

Before releasing a vertical integration, verify:

1. **Manifest & Compatibility:** `validateVerticalManifest`, `assertHostCompatibility`, and `assertNoVerticalCollisions` pass; zero reserved prefix/role collisions.
2. **Cross-Engine Parity:** Vertical migrations, outbox dual-uniqueness (`F4`), SSO replay cache, and public-route rate/nonce tables pass on SQLite, Turso, and PostgreSQL.
3. **Authorization Matrix:** State-transition auth, `F2` assignment-level scope isolation (multi-role user cannot union scopes across roles), `portalOnly` `403` isolation, and IDOR checks across all routes/reports/documents.
4. **Transaction & Delivery Integrity:** Mode A single-DB atomic rollback on injected domain/WORM failure; Mode B outbox crash/lease-loss/timeout GET-before-repost/dead-letter replay + `reconcileVerticalAccounting` pass.
5. **SSO & Public-Route Security:** Ed25519 key rotation/retirement, `<= 60s` TTL, `jti` replay rejection, zero URL assertions, `strict`-mode `503 E_AUTH_UNAVAILABLE` during network partition, `standard`-mode signed push revocation + retry + `<= 60s` fallback, public-route rate/nonce/PII-redaction pass.
6. **Zero-Byte Flag-OFF Proof:** Building `sure-accounting` with all optional/vertical env vars unset leaves `0` vertical inputs in `ui/dist/app.metafile.json` and `dist/sea.metafile.json` and `0` sentinels in `ui/dist/app.js` and the SEA binary.

For a complete working reference implementation of all Mode A, Mode B, UI, and public-route hooks, inspect the generic in-repo test fixture at `packages/host-node/test/fixtures/dummy-vertical/`.
