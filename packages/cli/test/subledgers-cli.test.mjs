// SPDX-License-Identifier: MIT
// Phase 6B CLI tests: dual human/--agent verbs for subledgers, bank import,
// FX, budgets, scheduled journals and optional AI workflows; lazy imports
// preserved by the opt-in import blocker; auth-active RBAC/MFA denial.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAccountingAuth, initCoreBook, openDriver } from "@shing.wong/sure-accounting-host-node";
import { generateTotp } from "@shing.wong/sure-state";

if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-sub-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    input: options.input,
    cwd: options.cwd ?? root,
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
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, `expected one JSON line, got: ${result.stdout}${result.stderr}`);
  return { result, body: JSON.parse(lines[0]) };
}

test("subledger CLI: end-to-end AR/AP/bank/FX/budget/schedule/AI + reports", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "sub.db");
  const env = {
    SURE_ACCOUNTING_WORM_SIMULATOR: "memory",
    SURE_ACCOUNTING_WORM_BUCKET: "cli-test-bucket",
    SURE_ACCOUNTING_WORM_KEY_DIR: join(dir, "keys"),
  };
  const opts = { env };
  const ok = (result, label) => {
    assert.equal(result.result.code, 0, `${label}: ${result.result.stdout}${result.result.stderr}`);
    assert.equal(result.body.ok, true, `${label}: ${JSON.stringify(result.body)}`);
    return result.body.data;
  };
  ok(agent({ command: "init", args: { db, modules: "subledgers,advanced-gl,ai,worm,multi-company", "base-currency": "USD" } }, opts), "init");
  ok(agent({ command: "coa.apply", args: { db, template: "us-small-business-gaap" } }, opts), "coa apply");
  {
    const raw = new DatabaseSync(db);
    raw.exec("PRAGMA foreign_keys = ON");
    raw.prepare("INSERT INTO commodities (id, company_id, namespace, mnemonic, fullname, fraction, quote_flag, quote_source, version) VALUES ('eur-cli', 'default', 'CURRENCY', 'EUR', 'Euro', 100, 0, NULL, 1)").run();
    raw.close();
  }
  const customer = ok(agent({ command: "customer.add", args: { db, name: "Acme CLI" } }, opts), "customer add").customer;
  const vendor = ok(
    agent({ command: "vendor.add", args: { db, name: "Acme Vendor", "is-1099": true, "tax-id": "12-3456789" } }, opts),
    "vendor add",
  ).vendor;
  const listed = ok(agent({ command: "customer.list", args: { db } }, opts), "customer list");
  assert.equal(listed.count, 1);
  const invoice = ok(
    agent(
      {
        command: "invoice.create",
        args: {
          db,
          "doc-type": "invoice",
          number: "INV-CLI-1",
          "customer-id": customer.id,
          "issue-date": "2026-01-10",
          "due-date": "2026-02-10",
          currency: "USD",
          "created-by": "clerk",
          lines: [{ account: "4020", description: "Service", quantity: "1", unitPrice: "100.00", taxAmount: "10.00" }],
        },
      },
      opts,
    ),
    "invoice create",
  ).invoice;
  ok(agent({ command: "invoice.approve", args: { db, id: invoice.id, "approved-by": "controller" } }, opts), "invoice approve");
  const posted = ok(
    agent({ command: "invoice.post", args: { db, id: invoice.id, "posted-by": "controller", role: "controller" } }, opts),
    "invoice post",
  );
  assert.equal(posted.invoice.status, "posted");
  const paid = ok(
    agent({ command: "payment.apply", args: { db, "invoice-id": invoice.id, "payment-date": "2026-01-15", "created-by": "clerk" } }, opts),
    "payment apply",
  );
  assert.equal(paid.invoice.status, "paid");
  // A bill + batch
  const bill = ok(
    agent(
      {
        command: "bill.create",
        args: {
          db,
          number: "BILL-CLI-1",
          "vendor-id": vendor.id,
          "issue-date": "2026-01-20",
          "due-date": "2026-02-20",
          currency: "USD",
          "created-by": "clerk",
          lines: [{ account: "5600", description: "Rent", amount: "200.00" }],
        },
      },
      opts,
    ),
    "bill create",
  ).invoice;
  ok(agent({ command: "bill.approve", args: { db, id: bill.id, "approved-by": "controller" } }, opts), "bill approve");
  ok(
    agent({ command: "bill.post", args: { db, id: bill.id, "posted-by": "controller", role: "controller" } }, opts),
    "bill post",
  );
  const batch = ok(
    agent({ command: "payment-batch.create", args: { db, "batch-date": "2026-01-25", "invoice-ids": bill.id, "created-by": "clerk" } }, opts),
    "batch create",
  ).batch;
  ok(agent({ command: "payment-batch.approve", args: { db, id: batch.id, "approved-by": "controller" } }, opts), "batch approve");
  ok(
    agent({ command: "payment-batch.post", args: { db, id: batch.id, "posted-by": "controller", role: "controller" } }, opts),
    "batch post",
  );
  // Bank import (QIF via file) + match + reconcile session
  const qifPath = join(dir, "statement.qif");
  writeFileSync(qifPath, "!Type:Bank\nD01/15/2026\nT110.00\nPCustomer payment\n^", "utf8");
  const imported = ok(
    agent({ command: "bank.import", args: { db, account: "1010", file: qifPath, format: "qif" } }, opts),
    "bank import",
  );
  assert.equal(imported.parsed.lineCount, 1);
  const matched = ok(agent({ command: "bank.match", args: { db, "statement-id": imported.statement.id } }, opts), "bank match");
  assert.equal(matched.matched, 1);
  const session = ok(
    agent({ command: "bank.session.start", args: { db, account: "1010", "statement-id": imported.statement.id, "started-by": "clerk" } }, opts),
    "session start",
  ).session;
  // Bank balance after 110 in - 200 out = 90? QIF only says 110 ending, so completion fails closed with E_RECONCILIATION_MISMATCH.
  const mismatch = agent({ command: "bank.session.complete", args: { db, "session-id": session.id, "closed-by": "controller" } }, opts);
  assert.equal(mismatch.result.code, 1);
  assert.equal(mismatch.body.code, "E_RECONCILIATION_MISMATCH");
  // FX
  ok(
    agent({ command: "fx.rate.set", args: { db, "from-currency": "EUR", "to-currency": "USD", rate: "1.10", date: "2026-01-31" } }, opts),
    "fx rate set",
  );
  const rate = ok(
    agent({ command: "fx.rate.get", args: { db, "from-currency": "USD", "to-currency": "EUR", date: "2026-01-31" } }, opts),
    "fx rate get",
  );
  assert.equal(rate.rate.num, "10");
  // Budget
  const budget = ok(agent({ command: "budget.create", args: { db, name: "CLI Budget", "fiscal-year": 2026 } }, opts), "budget create").budget;
  ok(
    agent({ command: "budget.amount.set", args: { db, "budget-id": budget.id, account: "5600", period: "2026-01", amount: "250.00" } }, opts),
    "budget amount",
  );
  const variance = ok(agent({ command: "budget.variance", args: { db, "budget-id": budget.id } }, opts), "budget variance");
  assert.equal(variance.rows.length, 1);
  // Period + scheduled
  ok(agent({ command: "period.open", args: { db, name: "2026", start: "2026-01-01", end: "2026-12-31" } }, opts), "period open");
  const scheduled = ok(
    agent(
      {
        command: "scheduled.create",
        args: {
          db,
          name: "Monthly rent",
          frequency: "monthly",
          "start-date": "2026-02-01",
          template: {
            currencyId: posted.invoice.currencyId,
            description: "Monthly rent",
            splits: [
              { account: "5600", value: "25.00" },
              { account: "1010", value: "-25.00" },
            ],
          },
        },
      },
      opts,
    ),
    "scheduled create",
  ).scheduled;
  assert.equal(scheduled.status, "active");
  const runs = ok(agent({ command: "scheduled.run", args: { db, "as-of": "2026-04-01" } }, opts), "scheduled run");
  assert.equal(runs.runs.length, 3);
  const rerun = ok(agent({ command: "scheduled.run", args: { db, "as-of": "2026-04-01" } }, opts), "scheduled rerun");
  assert.equal(rerun.runs.length, 0);
  // AI ingest -> approve/post -> QA/checklist
  const receipt = join(dir, "receipt.txt");
  writeFileSync(receipt, `Vendor: ${vendor.name}\nDate: 2026-03-05\nTotal: 30.00\nAccount: 5600\n`, "utf8");
  const ingested = ok(agent({ command: "ai.ingest", args: { db, file: receipt, filename: "receipt.txt", "created-by": "intake" } }, opts), "ai ingest");
  assert.equal(ingested.proposal.status, "pending");
  const approved = ok(
    agent(
      { command: "ai.approve", args: { db, "proposal-id": ingested.proposal.id, "approved-by": "controller", post: true, "mfa-verified": true, role: "controller" } },
      opts,
    ),
    "ai approve",
  );
  assert.equal(approved.proposal.status, "applied");
  const qa = ok(agent({ command: "ai.qa", args: { db, question: "What is the rent expense balance?" } }, opts), "ai qa");
  assert.equal(qa.readOnly, true);
  const checklist = ok(agent({ command: "ai.checklist", args: { db, "as-of": "2026-12-31" } }, opts), "ai checklist");
  assert.ok(Array.isArray(checklist.items));
  // Reports (sure-document HTML + JSON)
  const agingOut = join(dir, "ar-aging.html");
  ok(
    agent({ command: "report", args: { db, type: "ar-aging", currency: "USD", "as-of": "2026-12-31", format: "html", out: agingOut } }, opts),
    "ar aging report",
  );
  assert.match(readFileSync(agingOut, "utf8"), /Accounts Receivable Aging/);
  const budgetOut = join(dir, "budget.html");
  ok(
    agent({ command: "report", args: { db, type: "budget-variance", "budget-id": budget.id, format: "html", out: budgetOut } }, opts),
    "budget report",
  );
  assert.match(readFileSync(budgetOut, "utf8"), /Budget vs Actual/);
  // Human-mode command sample and fail-closed flags.
  const human = run(["vendor", "list", "--db", db], opts);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /Acme Vendor/);
  const unknown = agent({ command: "invoice.create", args: { db, unexpected: true } }, opts);
  assert.equal(unknown.result.code, 2);
  assert.equal(unknown.body.code, "E_CLI_ARGS");
  const disabled = agent({ command: "invoice.email", args: { db, id: invoice.id, from: "a@example.test", to: "b@example.test" } }, opts);
  assert.equal(disabled.result.code, 1);
  assert.equal(disabled.body.code, "E_MAIL_DISABLED");
});

test("subledger CLI auth-active RBAC/MFA enforcement", async (t) => {
  const dir = tempDir(t);
  const db = join(dir, "auth-sub.db");
  const driver = await openDriver({ engine: "sqlite", path: db });
  const env = {
    SURE_ACCOUNTING_MFA_KEY: process.env.SURE_ACCOUNTING_MFA_KEY,
    SURE_ACCOUNTING_WORM_SIMULATOR: "memory",
    SURE_ACCOUNTING_WORM_BUCKET: "cli-auth-bucket",
    SURE_ACCOUNTING_WORM_KEY_DIR: join(dir, "keys"),
  };
  const ownerPw = `Pw-${randomBytes(6).toString("hex")}A1`;
  const controllerPw = `Pw-${randomBytes(6).toString("hex")}A1`;
  const clerkPw = `Pw-${randomBytes(6).toString("hex")}A1`;
  let ownerToken;
  let clerkToken;
  let pendingToken;
  let controllerToken;
  let controllerSecret;
  let clerkId;
  try {
    await initCoreBook(driver, {
      companyId: "auth-co",
      legalName: "Auth Co",
      baseCurrency: "USD",
      modules: ["multi-company", "auth", "subledgers", "advanced-gl", "worm"],
      wormEnabled: true,
      wormMode: "outbox",
    });
    const auth = await createAccountingAuth({ driver });
    const owner = await auth.register("sub-owner@example.test", ownerPw);
    const controller = await auth.register("sub-controller@example.test", controllerPw);
    const clerk = await auth.register("sub-clerk@example.test", clerkPw);
    clerkId = clerk.identity.id;
    await auth.assignRole({ companyId: "auth-co", userId: owner.identity.id, role: "company_owner" });
    await auth.assignRole({ companyId: "auth-co", userId: controller.identity.id, role: "controller" });
    await auth.assignRole({ companyId: "auth-co", userId: clerk.identity.id, role: "ap_ar_clerk" });
    const enroll = await auth.enrollMfa(controller.token);
    controllerSecret = enroll.secret;
    await auth.confirmMfa(controller.token, generateTotp(enroll.secret, { time: Date.now() }));
    ownerToken = (await auth.login("sub-owner@example.test", ownerPw)).token;
    clerkToken = (await auth.login("sub-clerk@example.test", clerkPw)).token;
    pendingToken = (await auth.login("sub-controller@example.test", controllerPw)).token;
    controllerToken = (
      await auth.login("sub-controller@example.test", controllerPw, {
        code: generateTotp(enroll.secret, { time: Date.now() + 30_000 }),
      })
    ).token;
  } finally {
    await driver.close();
  }
  const authed = (envelope, token) => agent(envelope, { env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: token }, dataDir: dir });
  const owner = await authed({ command: "coa.apply", args: { db, template: "us-small-business-gaap" } }, ownerToken);
  assert.equal(owner.result.code, 0, owner.result.stdout + owner.result.stderr);
  // No token fails closed.
  const noToken = agent({ command: "customer.list", args: { db } }, { env, dataDir: dir });
  assert.equal(noToken.result.code, 3);
  assert.equal(noToken.body.code, "E_AUTH_UNAUTHENTICATED");
  // Pre-MFA session rejected for sensitive new commands.
  const preMfa = authed({ command: "customer.add", args: { db, name: "Blocked" } }, pendingToken);
  assert.equal(preMfa.result.code, 3, preMfa.result.stdout);
  assert.equal(preMfa.body.code, "E_MFA_REQUIRED");
  // Clerk (ap_ar_clerk) can manage customers/invoices but cannot post journals.
  const customer = authed({ command: "customer.add", args: { db, name: "Auth Customer" } }, clerkToken);
  assert.equal(customer.result.code, 0, customer.result.stdout + customer.result.stderr);
  const customerId = customer.body.data.customer.id;
  const invoice = authed(
    {
      command: "invoice.create",
      args: {
        db,
        "doc-type": "invoice",
        number: "AUTH-INV-1",
        "customer-id": customerId,
        "issue-date": "2026-01-10",
        currency: "USD",
        lines: [{ account: "4020", description: "Service", amount: "50.00" }],
      },
    },
    clerkToken,
  );
  assert.equal(invoice.result.code, 0, invoice.result.stdout + invoice.result.stderr);
  assert.equal(invoice.body.data.invoice.createdBy, clerkId);
  const invoiceId = invoice.body.data.invoice.id;
  const selfApprove = authed({ command: "invoice.approve", args: { db, id: invoiceId } }, clerkToken);
  assert.equal(selfApprove.result.code, 3, selfApprove.result.stdout);
  assert.equal(selfApprove.body.code, "E_AUTH_DENIED");
  const clerkPost = authed({ command: "invoice.post", args: { db, id: invoiceId } }, clerkToken);
  assert.equal(clerkPost.result.code, 3, clerkPost.result.stdout);
  assert.equal(clerkPost.body.code, "E_AUTH_DENIED");
  // Verified controller can approve and post.
  const approve = authed({ command: "invoice.approve", args: { db, id: invoiceId } }, controllerToken);
  assert.equal(approve.result.code, 0, approve.result.stdout + approve.result.stderr);
  const post = authed({ command: "invoice.post", args: { db, id: invoiceId } }, controllerToken);
  assert.equal(post.result.code, 0, post.result.stdout + post.result.stderr);
  assert.equal(post.body.data.invoice.status, "posted");
  // Self-asserted overrides are rejected while auth is active.
  const override = authed({ command: "invoice.create", args: { db, role: "controller", "doc-type": "invoice", number: "X", "customer-id": customerId, "issue-date": "2026-01-11", currency: "USD", lines: [{ account: "4020", amount: "1.00" }] } }, clerkToken);
  assert.equal(override.result.code, 3);
  assert.equal(override.body.code, "E_AUTH_DENIED");
  void controllerSecret;
  void pendingToken;
});


test("new opt-in host modules remain lazy and are blocked on default boot", () => {
  const registerHooks = pathToFileURL(join(here, "register-lazy-hooks.mjs")).href;
  for (const specifier of [
    "@shing.wong/sure-accounting-host-node/subledgers",
    "@shing.wong/sure-accounting-host-node/ai-workflows",
    "@shing.wong/sure-accounting-host-node/bank-import",
    "@shing.wong/sure-mail-model",
  ]) {
    const blocked = spawnSync(
      process.execPath,
      ["--import", registerHooks, "--input-type=module", "-e", `await import(${JSON.stringify(specifier)})`],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.notEqual(blocked.status, 0, `${specifier} must be blocked during default boot`);
    assert.match(`${blocked.stderr}${blocked.stdout}`, /E_LAZY_IMPORT_FORBIDDEN/);
  }
});
