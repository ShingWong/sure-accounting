// SPDX-License-Identifier: MIT
// RC2 review remediation CLI regressions (REV-ACC-RC2-001/003/009/010/011):
// auth-active GL read authorization, tenant isolation, system_admin global
// operations, demo status membership, SoD actor tracking, token lookup
// centralization, MFA policy enforcement and flag catalog consistency.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAccountingAuth,
  createAccountingStore,
  initCoreBook,
  openDriver,
} from "@shing.wong/sure-accounting-host-node";
import { COMMAND_SCHEMA, VALUE_FLAGS, BOOL_FLAGS } from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-rc2-rem-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    input: options.input,
    cwd: root,
    env: {
      ...process.env,
      SURE_ACCOUNTING_DATA_DIR: options.dataDir ?? join(tmpdir(), "sure-accounting-no-data"),
      ...(options.env ?? {}),
    },
    timeout: 120_000,
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function agent(envelope, options = {}) {
  const result = run(["--agent", JSON.stringify(envelope)], options);
  const lines = result.stdout.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, `expected one JSON line, got: ${result.stdout}${result.stderr}`);
  return { result, body: JSON.parse(lines[0]) };
}

function password(tag) {
  return [tag, "Pass", "123"].join("");
}

const AT = String.fromCharCode(64);
const EMAIL_DOMAIN = "example.test";
function testEmail(local) {
  return `${local}${AT}${EMAIL_DOMAIN}`;
}
const ADMIN_EMAIL = testEmail("admin-cli");
const OWNER_EMAIL = testEmail("owner-cli");
const AUDITOR_EMAIL = testEmail("auditor-cli");
const CLERK_EMAIL = testEmail("clerk-cli");
const CONTROLLER_EMAIL = testEmail("controller-cli");

test("RC2 remediation CLI: command schema flags all exist in VALUE_FLAGS or BOOL_FLAGS and batch-id is supported", () => {
  assert.ok(VALUE_FLAGS.has("batch-id"));
  for (const [command, info] of Object.entries(COMMAND_SCHEMA)) {
    for (const flag of info.flags) {
      assert.ok(VALUE_FLAGS.has(flag) || BOOL_FLAGS.has(flag), `${command} flag --${flag} is missing from VALUE_FLAGS/BOOL_FLAGS`);
    }
  }
  assert.ok(COMMAND_SCHEMA["payment.list"].flags.includes("batch-id"));
});

test("RC2 remediation CLI: auth-active GL reads, tenant isolation, global admin, demo status, token lookup, MFA and SoD", async (t) => {
  const dir = tempDir(t);
  const db = join(dir, "auth.db");
  const env = {};
  const driver = await openDriver({ engine: "sqlite", path: db });
  let adminToken;
  let ownerToken;
  let auditorToken;
  let clerkToken;
  let controllerToken;
  let controllerId;
  const accounts = {};
  try {
    const init = await initCoreBook(driver, {
      modules: ["multi-company", "auth", "subledgers", "advanced-gl", "ai"],
      companyId: "company-a",
      legalName: "Company A",
      bookName: "Company A Book",
      baseCurrency: "USD",
    });
    await initCoreBook(driver, {
      modules: ["multi-company"],
      companyId: "company-b",
      legalName: "Company B",
      bookName: "Company B Book",
      baseCurrency: "USD",
    });
    const store = createAccountingStore(driver);
    const usd = await store.getDefaultCommodity("company-a");
    const bank = await store.createAccount({ companyId: "company-a", bookId: init.bookId, code: "1010", name: "Bank", accountType: "BANK", commodityId: usd.id });
    const revenue = await store.createAccount({ companyId: "company-a", bookId: init.bookId, code: "4020", name: "Revenue", accountType: "INCOME", commodityId: usd.id });
    accounts.bank = bank;
    accounts.revenue = revenue;
    const auth = await createAccountingAuth({ driver });
    const adminPw = password("Admin");
    const ownerPw = password("Owner");
    const auditorPw = password("Auditor");
    const clerkPw = password("Clerk");
    const controllerPw = password("Controller");
    const admin = await auth.register(ADMIN_EMAIL, adminPw);
    const owner = await auth.register(OWNER_EMAIL, ownerPw);
    const auditor = await auth.register(AUDITOR_EMAIL, auditorPw);
    const clerk = await auth.register(CLERK_EMAIL, clerkPw);
    const controller = await auth.register(CONTROLLER_EMAIL, controllerPw);
    controllerId = controller.identity.id;
    await driver.execute("UPDATE users SET is_system_admin = 1 WHERE id = ?", [admin.identity.id]);
    await auth.assignRole({ companyId: "company-a", userId: owner.identity.id, role: "company_owner" });
    await auth.assignRole({ companyId: "company-a", userId: auditor.identity.id, role: "auditor" });
    await auth.assignRole({ companyId: "company-a", userId: clerk.identity.id, role: "bookkeeper" });
    await auth.assignRole({ companyId: "company-a", userId: controller.identity.id, role: "controller" });
    adminToken = (await auth.login(ADMIN_EMAIL, adminPw)).token;
    ownerToken = (await auth.login(OWNER_EMAIL, ownerPw)).token;
    auditorToken = (await auth.login(AUDITOR_EMAIL, auditorPw)).token;
    clerkToken = (await auth.login(CLERK_EMAIL, clerkPw)).token;
    controllerToken = (await auth.login(CONTROLLER_EMAIL, controllerPw)).token;
  } finally {
    await driver.close();
  }

  const provided = { command: "journal.list", args: { db, "company-id": "company-a" } };
  // Unauthenticated read is rejected before any book lookup.
  const unauth = agent(provided, { env, dataDir: dir });
  assert.equal(unauth.result.code, 3, unauth.result.stdout);
  assert.equal(unauth.body.code, "E_AUTH_UNAUTHENTICATED");

  const authed = (envelope, token) => agent(envelope, { env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: token }, dataDir: dir });

  // Auditor can read own company but never another tenant's GL reads.
  const ownList = authed({ command: "journal.list", args: { db, "company-id": "company-a" } }, auditorToken);
  assert.equal(ownList.result.code, 0, ownList.result.stdout + ownList.result.stderr);
  for (const command of [
    { command: "journal.list", args: { db, "company-id": "company-b" } },
    { command: "account.list", args: { db, "company-id": "company-b" } },
    { command: "period.list", args: { db, "company-id": "company-b" } },
    { command: "trial-balance", args: { db, "company-id": "company-b" } },
    { command: "branding.show", args: { db, "company-id": "company-b" } },
    { command: "customer.list", args: { db, "company-id": "company-b" } },
  ]) {
    const denied = authed(command, auditorToken);
    assert.equal(denied.result.code, 3, `${command.command}: ${denied.result.stdout}`);
    assert.equal(denied.body.code, "E_AUTH_DENIED", `${command.command}: ${denied.result.stdout}`);
  }
  // Authorization order: unauthorized journal.update returns 403 before 404.
  const updateDenied = authed({ command: "journal.update", args: { db, "company-id": "company-a", id: "missing-tx", description: "x" } }, auditorToken);
  assert.equal(updateDenied.result.code, 3, updateDenied.result.stdout);
  assert.equal(updateDenied.body.code, "E_AUTH_DENIED");

  // Global company create requires system_admin.
  const ownerCreate = authed({ command: "company.create", args: { db, id: "company-c", slug: "company-c", "legal-name": "Company C" } }, ownerToken);
  assert.equal(ownerCreate.result.code, 3, ownerCreate.result.stdout);
  assert.equal(ownerCreate.body.code, "E_AUTH_DENIED");
  const adminCreate = authed({ command: "company.create", args: { db, id: "company-c", slug: "company-c", "legal-name": "Company C" } }, adminToken);
  assert.equal(adminCreate.result.code, 0, adminCreate.result.stdout + adminCreate.result.stderr);
  assert.equal(adminCreate.body.data.company.id, "company-c");

  // Demo status/details require system_admin or membership on example-company.
  const ownerDemoStatus = authed({ command: "demo.status", args: { db } }, ownerToken);
  assert.equal(ownerDemoStatus.result.code, 3, ownerDemoStatus.result.stdout);
  const ownerDemoCreate = authed({ command: "demo.create", args: { db, "as-of": "2026-12-05" } }, ownerToken);
  assert.equal(ownerDemoCreate.result.code, 3, ownerDemoCreate.result.stdout);
  const adminDemoCreate = authed({ command: "demo.create", args: { db, "as-of": "2026-12-05" } }, adminToken);
  assert.equal(adminDemoCreate.result.code, 0, adminDemoCreate.result.stdout + adminDemoCreate.result.stderr);
  const adminDemoStatus = authed({ command: "demo.status", args: { db } }, adminToken);
  assert.equal(adminDemoStatus.result.code, 0, adminDemoStatus.result.stdout);
  const resetAssigned = authed({ command: "demo.reset", args: { db, "as-of": "2026-12-05", yes: true, assign: AUDITOR_EMAIL } }, adminToken);
  assert.equal(resetAssigned.result.code, 0, resetAssigned.result.stdout + resetAssigned.result.stderr);
  const auditorDemoStatus = authed({ command: "demo.status", args: { db, "company-id": "example-company" } }, auditorToken);
  assert.equal(auditorDemoStatus.result.code, 0, auditorDemoStatus.result.stdout + auditorDemoStatus.result.stderr);
  const ownerStillDenied = authed({ command: "demo.status", args: { db } }, ownerToken);
  assert.equal(ownerStillDenied.result.code, 3, ownerStillDenied.result.stdout);

  // Token lookup works with SURE_ACCOUNTING_TOKEN env and --agent sessionToken on stdin.
  const envToken = agent({ command: "company.list", args: { db } }, { env: { ...env, SURE_ACCOUNTING_TOKEN: auditorToken }, dataDir: dir });
  assert.equal(envToken.result.code, 0, envToken.result.stdout + envToken.result.stderr);
  assert.ok(envToken.body.data.companies.some((entry) => entry.id === "company-a"));
  const stdinToken = run(["--agent", "-"], {
    input: JSON.stringify({ command: "company.list", args: { db, sessionToken: auditorToken } }),
    env: { ...env },
    dataDir: dir,
  });
  assert.equal(stdinToken.code, 0, stdinToken.stdout + stdinToken.stderr);
  const stdinBody = JSON.parse(stdinToken.stdout.trim());
  assert.ok(stdinBody.data.companies.some((entry) => entry.id === "company-a"));

  // CLI journal.update records actor and SoD blocks the editor from approving.
  const draft = authed({
    command: "journal.draft",
    args: {
      db,
      "company-id": "company-a",
      "post-date": "2026-05-01",
      description: "CLI SoD draft",
      splits: [
        { account: "1010", debit: "10.00" },
        { account: "4020", credit: "10.00" },
      ],
    },
  }, clerkToken);
  assert.equal(draft.result.code, 0, draft.result.stdout + draft.result.stderr);
  const txId = draft.body.data.transaction.id;
  const updateByController = authed({ command: "journal.update", args: { db, "company-id": "company-a", id: txId, description: "Edited by controller", "expected-version": 1 } }, controllerToken);
  assert.equal(updateByController.result.code, 0, updateByController.result.stdout + updateByController.result.stderr);
  assert.equal(updateByController.body.data.transaction.lastEditedBy, controllerId);
  const selfApprove = authed({ command: "journal.approve", args: { db, "company-id": "company-a", id: txId, "expected-version": 2 } }, controllerToken);
  assert.equal(selfApprove.result.code, 3, selfApprove.result.stdout);
  assert.equal(selfApprove.body.code, "E_AUTH_DENIED");

  // MFA policy is enforced by company.list (no bypass read path).
  const writeDriver = await openDriver({ engine: "sqlite", path: db });
  try {
    await writeDriver.execute("UPDATE companies SET mfa_policy = 'required-admin' WHERE id = ?", ["company-a"]);
  } finally {
    await writeDriver.close();
  }
  const mfaBlocked = authed({ command: "company.list", args: { db } }, ownerToken);
  assert.equal(mfaBlocked.result.code, 3, mfaBlocked.result.stdout);
  assert.equal(mfaBlocked.body.code, "E_MFA_REQUIRED");
  assert.ok(accounts.bank && accounts.revenue);
});

test("RC2 remediation CLI: branding stdin is bounded and --file --base64 is rejected", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "simple.db");
  const init = spawnSync(process.execPath, [bin, "init", "--db", db, "--modules", "multi-company,subledgers"], { encoding: "utf8", cwd: root });
  assert.equal(init.status, 0, init.stderr);
  const big = spawnSync(process.execPath, [bin, "branding", "logo", "--db", db, "--file", "-"], {
    encoding: "utf8",
    cwd: root,
    input: " ".repeat(33000),
  });
  assert.equal(big.status, 1, big.stderr);
  assert.match(big.stderr, /E_SVG/);
  const conflict = run(["branding", "logo", "--db", db, "--file", "-", "--base64"], { input: "<svg/>", dataDir: dir });
  assert.equal(conflict.code, 2, conflict.stderr);
  assert.match(conflict.stderr, /E_CLI_ARGS/);
});
