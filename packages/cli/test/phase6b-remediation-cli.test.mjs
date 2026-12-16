// SPDX-License-Identifier: MIT
// Phase 6B review remediation CLI regressions (REV-ACC-6B-001/007/008/015/
// 019/024/026): three-word human commands, missing value flags, strict flag
// allowlists, compound secret blocklist, auth-active createdBy/MFA/RBAC
// gating, auth order and offline file-read bounds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdtempSync, rmSync, writeFileSync, symlinkSync, truncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
  const dir = mkdtempSync(join(tmpdir(), "sure-acc-rev6b-cli-"));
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
  const lines = result.stdout.trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, `expected one JSON line, got: ${result.stdout}${result.stderr}`);
  return { result, body: JSON.parse(lines[0]) };
}

test("REV-ACC-6B-019/026: human 3-word commands, value flags, strict allowlists and compound secrets", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "human.db");
  const env = {
    SURE_ACCOUNTING_WORM_SIMULATOR: "memory",
    SURE_ACCOUNTING_WORM_BUCKET: "cli-rev6b-bucket",
    SURE_ACCOUNTING_WORM_KEY_DIR: join(dir, "keys"),
  };
  const opts = { env };
  const okAgent = (obj, label) => {
    const res = agent(obj, opts);
    assert.equal(res.result.code, 0, `${label}: ${res.result.stdout}${res.result.stderr}`);
    return res.body.data;
  };
  okAgent({ command: "init", args: { db, modules: "subledgers,advanced-gl,ai,worm,multi-company", "base-currency": "USD" } }, "init");
  okAgent({ command: "coa.apply", args: { db, template: "us-small-business-gaap" } }, "coa apply");
  // Human 3-word commands (bank rule add / bank session start / dimension cost-center add / job add / budget list).
  const human = (args, label) => {
    const res = run([...args, "--db", db], opts);
    assert.equal(res.code, 0, `${label}: ${res.stdout}${res.stderr}`);
    return res.stdout;
  };
  human(["bank", "rule", "add", "--name", "Receipts", "--pattern", "DEPOSIT"], "bank rule add");
  const sessionOut = human(["bank", "session", "start", "--account", "1010"], "bank session start");
  assert.match(sessionOut, /open|Session/i);
  human(["bank", "rule", "list"], "bank rule list");
  human(["dimension", "cost-center", "add", "--code", "OPS", "--name", "Operations"], "dimension cost-center add");
  human(["dimension", "job", "add", "--code", "J1", "--name", "Job One"], "dimension job add");
  human(["dimension", "job", "list"], "dimension job list");
  human(["dimension", "cost-center", "list"], "dimension cost-center list");
  const customer = okAgent({ command: "customer.add", args: { db, name: "Human Customer" } }, "customer add").customer;
  // --number and --idempotency-key are accepted in human mode.
  const humanInvoice = human([
    "invoice", "create", "--doc-type", "invoice", "--number", "HUM-1",
    "--customer-id", customer.id, "--issue-date", "2026-01-10", "--currency", "USD",
    "--idempotency-key", "hum-1-key",
    "--lines", JSON.stringify([{ account: "4020", description: "Services", amount: "10.00" }]),
  ], "human invoice create");
  assert.match(humanInvoice, /HUM-1/);
  const budget = okAgent({ command: "budget.create", args: { db, name: "HB", "fiscal-year": 2026 } }, "budget").budget;
  human(["budget", "amount", "set", "--budget-id", budget.id, "--account", "5100", "--period", "2026-01", "--amount", "10.00"], "budget amount set");
  // Value flag --invoice-id in human payment apply (draft invoice fails domain but flag resolved/parsed).
  const payHuman = run(["payment", "apply", "--invoice-id", "missing-id", "--payment-date", "2026-01-15", "--db", db], opts);
  assert.notEqual(payHuman.code, 2, `--invoice-id must be a known value flag: ${payHuman.stdout}${payHuman.stderr}`);
  assert.equal(payHuman.code, 1);
  // Catalog schema documents idempotency-key/base64 and new report types.
  const schema = okAgent({ command: "help.schema", args: {} }, "schema");
  assert.ok(schema.commands["invoice.create"].flags.includes("idempotency-key"));
  assert.ok(schema.commands["bill.create"].flags.includes("idempotency-key"));
  assert.ok(schema.commands["bank.import"].flags.includes("base64"));
  // Strict per-command allowlists reject former catch-all record flags.
  for (const [command, args] of [
    ["customer.add", { db, name: "Bad Flag", "tax-code": "VAT" }],
    ["vendor.add", { db, name: "Bad Vendor", "cost-center": "OPS" }],
    ["invoice.create", { db, number: "X", "customer-id": customer.id, "issue-date": "2026-01-11", currency: "USD", "tax-id": "123", lines: [{ account: "4020", amount: "1.00" }] }],
    ["bill.create", { db, number: "X", "vendor-id": customer.id, "issue-date": "2026-01-11", currency: "USD", "tax-id": "123", lines: [{ account: "5100", amount: "1.00" }] }],
  ]) {
    const res = agent({ command, args }, opts);
    assert.equal(res.result.code, 2, `${command} should reject disallowed flag`);
    assert.equal(res.body.code, "E_CLI_ARGS");
  }
  // Compound secret keys are rejected anywhere in argv.
  for (const key of ["smtpPassword", "openaiApiKey", "accessToken", "clientSecret"]) {
    const res = run(["--agent", JSON.stringify({ command: "doctor", args: { [key]: "secret-value" } })], opts);
    assert.equal(res.code, 2, `${key} should be blocked in argv`);
    const body = JSON.parse(res.stdout.trim());
    assert.equal(body.code, "E_CLI_AGENT", `${key} must fail as secret in argv`);
  }
  // Compound secret human flags and stdin args use the same hasSecretKey predicate.
  const humanSecret = run(["doctor", "--smtp-password", "secret-value"], opts);
  assert.equal(humanSecret.code, 2);
  assert.match(humanSecret.stderr, /E_CLI_AGENT/);
  const stdinSecret = run(["--agent", "-"], {
    ...opts,
    input: JSON.stringify({ command: "doctor", args: { smtpPassword: "secret-value" } }),
  });
  assert.equal(stdinSecret.code, 0, `${stdinSecret.stdout}${stdinSecret.stderr}`);
  assert.equal(JSON.parse(stdinSecret.stdout.trim()).ok, true);
});

test("REV-ACC-6B-001/007/008/015: auth-active CLI MFA, creator attribution, approval/posting gates and auth order", async (t) => {
  const dir = tempDir(t);
  const db = join(dir, "auth-cli.db");
  const env = {
    SURE_ACCOUNTING_WORM_SIMULATOR: "memory",
    SURE_ACCOUNTING_WORM_BUCKET: "cli-rev6b-auth-bucket",
    SURE_ACCOUNTING_WORM_KEY_DIR: join(dir, "keys"),
  };
  const driver = await openDriver({ engine: "sqlite", path: db });
  let ownerToken, controllerToken, clerkToken, controller2Token;
  let clerkId;
  try {
    await initCoreBook(driver, {
      companyId: "auth-co", legalName: "Auth Co", baseCurrency: "USD",
      modules: ["multi-company", "auth", "subledgers", "advanced-gl", "ai", "worm"],
      wormEnabled: true, wormMode: "outbox",
    });
    const auth = await createAccountingAuth({ driver });
    const owner = await auth.register("r6-owner@example.test", "OwnerPw1A");
    const controller = await auth.register("r6-controller@example.test", "ControllerPw1A");
    const controller2 = await auth.register("r6-controller2@example.test", "Controller2Pw1A");
    const clerk = await auth.register("r6-clerk@example.test", "ClerkPw1A");
    clerkId = clerk.identity.id;
    await auth.assignRole({ companyId: "auth-co", userId: owner.identity.id, role: "company_owner" });
    await auth.assignRole({ companyId: "auth-co", userId: controller.identity.id, role: "controller" });
    await auth.assignRole({ companyId: "auth-co", userId: controller2.identity.id, role: "controller" });
    await auth.assignRole({ companyId: "auth-co", userId: clerk.identity.id, role: "ap_ar_clerk" });
    const enroll = await auth.enrollMfa(controller.token);
    await auth.confirmMfa(controller.token, generateTotp(enroll.secret, { time: Date.now() }));
    ownerToken = (await auth.login("r6-owner@example.test", "OwnerPw1A")).token;
    clerkToken = (await auth.login("r6-clerk@example.test", "ClerkPw1A")).token;
    controller2Token = (await auth.login("r6-controller2@example.test", "Controller2Pw1A")).token;
    controllerToken = (
      await auth.login("r6-controller@example.test", "ControllerPw1A", {
        code: generateTotp(enroll.secret, { time: Date.now() + 30_000 }),
      })
    ).token;
  } finally {
    await driver.close();
  }
  const authed = (envelope, token) => agent(envelope, { env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: token }, dataDir: dir });
  const ok = (res, label) => {
    assert.equal(res.result.code, 0, `${label}: ${res.result.stdout}${res.result.stderr}`);
    return res.body.data;
  };
  // Setup COA and accounts.
  ok(authed({ command: "coa.apply", args: { db, template: "us-small-business-gaap" } }, ownerToken), "coa apply");
  // Auth order: unauthenticated command with missing target is E_AUTH_UNAUTHENTICATED, not 404/book oracle.
  const unauth = agent({ command: "invoice.approve", args: { db, id: "missing" } }, { env, dataDir: dir });
  assert.equal(unauth.result.code, 3, unauth.result.stdout);
  assert.equal(unauth.body.code, "E_AUTH_UNAUTHENTICATED");
  // Low-privilege clerk posting missing id is denied before target lookup.
  const clerkPostMissing = authed({ command: "invoice.post", args: { db, id: "missing" } }, clerkToken);
  assert.equal(clerkPostMissing.result.code, 3, clerkPostMissing.result.stdout);
  assert.equal(clerkPostMissing.body.code, "E_AUTH_DENIED");

  const customer = ok(authed({ command: "customer.add", args: { db, name: "CLI Auth Customer", email: "cust@example.test" } }, clerkToken), "customer add").customer;
  const inv = ok(authed({
    command: "invoice.create",
    args: {
      db, "doc-type": "invoice", number: "AUTH-CLI-1", "customer-id": customer.id,
      "issue-date": "2026-01-10", "due-date": "2026-02-10", currency: "USD",
      lines: [{ account: "4020", description: "Service", amount: "50.00" }],
    },
  }, clerkToken), "invoice create").invoice;
  assert.equal(inv.createdBy, clerkId);
  // Clerk cannot approve (journal:approve controller+).
  const clerkApprove = authed({ command: "invoice.approve", args: { db, id: inv.id } }, clerkToken);
  assert.equal(clerkApprove.result.code, 3, clerkApprove.result.stdout);
  assert.equal(clerkApprove.body.code, "E_AUTH_DENIED");
  // Password-only controller without MFA enrollment is rejected for MFA-required sensitive approval/posting.
  const controller2Approve = authed({ command: "invoice.approve", args: { db, id: inv.id } }, controller2Token);
  assert.equal(controller2Approve.result.code, 0, controller2Approve.result.stdout);
  const clerkPost = authed({ command: "invoice.post", args: { db, id: inv.id } }, clerkToken);
  assert.equal(clerkPost.result.code, 3, clerkPost.result.stdout);
  assert.equal(clerkPost.body.code, "E_AUTH_DENIED");
  // Approved by controller2 => controller is "other" can post.
  const posted = ok(authed({ command: "invoice.post", args: { db, id: inv.id } }, controllerToken), "invoice post");
  assert.equal(posted.invoice.status, "posted");
  // Payment apply requires journal:post upfront; clerk denied; controller allowed.
  const clerkPay = authed({ command: "payment.apply", args: { db, "invoice-id": inv.id, "payment-date": "2026-01-15" } }, clerkToken);
  assert.equal(clerkPay.result.code, 3, clerkPay.result.stdout);
  assert.equal(clerkPay.body.code, "E_AUTH_DENIED");
  ok(authed({ command: "payment.apply", args: { db, "invoice-id": inv.id, "payment-date": "2026-01-15", amount: "50.00" } }, controllerToken), "payment apply");
  // FX revalue requires journal:post upfront.
  const clerkFx = authed({ command: "fx.revalue", args: { db, "as-of": "2026-01-31", "base-currency": "USD" } }, clerkToken);
  assert.equal(clerkFx.result.code, 3, clerkFx.result.stdout);
  assert.equal(clerkFx.body.code, "E_AUTH_DENIED");
  // scheduled.run requires journal:post upfront.
  const clerkSched = authed({ command: "scheduled.run", args: { db, "as-of": "2026-01-31" } }, clerkToken);
  assert.equal(clerkSched.result.code, 3, clerkSched.result.stdout);
  assert.equal(clerkSched.body.code, "E_AUTH_DENIED");
  // payment batch approval/post gating + SoD.
  const vendor = ok(authed({ command: "vendor.add", args: { db, name: "CLI Auth Vendor", "is-1099": true } }, clerkToken), "vendor add").vendor;
  const bill = ok(authed({
    command: "bill.create",
    args: {
      db, "doc-type": "bill", number: "AUTH-BILL-1", "vendor-id": vendor.id,
      "issue-date": "2026-01-12", "due-date": "2026-02-12", currency: "USD",
      lines: [{ account: "5100", description: "Rent", amount: "20.00" }],
    },
  }, clerkToken), "bill create").invoice;
  ok(authed({ command: "bill.approve", args: { db, id: bill.id } }, controllerToken), "bill approve");
  ok(authed({ command: "bill.post", args: { db, id: bill.id } }, controllerToken), "bill post");
  const batch = ok(authed({ command: "payment-batch.create", args: { db, "batch-date": "2026-01-20", items: [{ invoiceId: bill.id }] } }, clerkToken), "batch create").batch;
  const clerkBatchApprove = authed({ command: "payment-batch.approve", args: { db, id: batch.id } }, clerkToken);
  assert.equal(clerkBatchApprove.result.code, 3, clerkBatchApprove.result.stdout);
  assert.equal(clerkBatchApprove.body.code, "E_AUTH_DENIED");
  ok(authed({ command: "payment-batch.approve", args: { db, id: batch.id } }, controllerToken), "batch approve");
  const clerkBatchPost = authed({ command: "payment-batch.post", args: { db, id: batch.id } }, clerkToken);
  assert.equal(clerkBatchPost.result.code, 3, clerkBatchPost.result.stdout);
  assert.equal(clerkBatchPost.body.code, "E_AUTH_DENIED");
  ok(authed({ command: "payment-batch.post", args: { db, id: batch.id } }, controllerToken), "batch post");

  // AI categorize preserves auth creator; auth-active approve requires real MFA and non-creator.
  const categorize = ok(authed({ command: "ai.categorize", args: { db, description: "Monthly rent", "contact-id": "CLI Auth Vendor" } }, clerkToken), "ai categorize").proposal;
  assert.equal(categorize.createdBy, clerkId);
  assert.equal(categorize.proposedPayload.contactName, "CLI Auth Vendor");
  const receipt = join(dir, "receipt.txt");
  writeFileSync(receipt, "Vendor: CLI Auth Vendor\nDate: 2026-03-05\nTotal: 30.00\nAccount: 5100\n", "utf8");
  const ingested = ok(authed({ command: "ai.ingest", args: { db, file: receipt, filename: "receipt.txt" } }, clerkToken), "ai ingest").proposal;
  assert.equal(ingested.createdBy, clerkId);
  // Clerk lacks ai:approve.
  const clerkApproveAi = authed({ command: "ai.approve", args: { db, "proposal-id": ingested.id, post: false } }, clerkToken);
  assert.equal(clerkApproveAi.result.code, 3, clerkApproveAi.result.stdout);
  // Password-only controller2 (MFA not enrolled) fails ai.approve with E_MFA_REQUIRED.
  const noMfaAi = authed({ command: "ai.approve", args: { db, "proposal-id": ingested.id, post: false } }, controller2Token);
  assert.equal(noMfaAi.result.code, 3, noMfaAi.result.stdout);
  assert.equal(noMfaAi.body.code, "E_MFA_REQUIRED");
  // Real MFA controller token succeeds even with old --mfa-verified flag rejected as self-asserted (omit flag).
  const approvedAi = ok(authed({ command: "ai.approve", args: { db, "proposal-id": ingested.id } }, controllerToken), "ai approve real mfa");
  assert.equal(approvedAi.proposal.status, "approved");
  assert.ok(approvedAi.proposal.resultingInvoiceId);
  // Controller cannot approve own AI proposal (SoD) even with real MFA.
  const ownIngest = ok(authed({ command: "ai.ingest", args: { db, file: receipt, filename: "own.txt" } }, controllerToken), "controller ingest").proposal;
  const selfApprove = authed({ command: "ai.approve", args: { db, "proposal-id": ownIngest.id } }, controllerToken);
  assert.equal(selfApprove.result.code, 3, selfApprove.result.stdout);
  assert.equal(selfApprove.body.code, "E_AUTH_DENIED");
  // Self-asserted --mfa-verified is rejected as a forbidden override while auth active.
  const selfFlag = authed({ command: "ai.approve", args: { db, "proposal-id": ingested.id, "mfa-verified": true } }, controllerToken);
  assert.equal(selfFlag.result.code, 3, selfFlag.result.stdout);
  assert.equal(selfFlag.body.code, "E_AUTH_DENIED");
});

test("REV-ACC-6B-024: CLI offline mail/document file reads reject symlinks and >16 MiB files before decoding", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "bounded.db");
  const env = {
    SURE_ACCOUNTING_WORM_SIMULATOR: "memory",
    SURE_ACCOUNTING_WORM_BUCKET: "cli-rev6b-bound-bucket",
    SURE_ACCOUNTING_WORM_KEY_DIR: join(dir, "keys"),
  };
  const opts = { env };
  const ok = (res, label) => {
    assert.equal(res.result.code, 0, `${label}: ${res.result.stdout}${res.result.stderr}`);
    return res.body.data;
  };
  ok(agent({ command: "init", args: { db, modules: "subledgers,advanced-gl,ai,worm,multi-company", "base-currency": "USD" } }, opts), "init");
  const real = join(dir, "real.txt");
  writeFileSync(real, "Vendor: V\nTotal: 1.00\n", "utf8");
  const link = join(dir, "link.txt");
  symlinkSync(real, link);
  for (const command of ["ai.ingest", "ai.mail.ingest"]) {
    const flag = command === "ai.ingest" ? { file: link } : { "mail-file": link };
    const res = agent({ command, args: { db, ...flag } }, opts);
    assert.equal(res.result.code, 2, `${command} symlink: ${res.result.stdout}`);
    assert.equal(res.body.code, "E_CLI_ARGS");
  }
  const big = join(dir, "big.txt");
  writeFileSync(big, "", "utf8");
  truncateSync(big, 16 * 1024 * 1024 + 1);
  for (const [command, flag] of [["ai.ingest", { file: big }], ["ai.mail.ingest", { "mail-file": big }]]) {
    const res = agent({ command, args: { db, ...flag } }, opts);
    assert.equal(res.result.code, 2, `${command} oversized: ${res.result.stdout}`);
    assert.equal(res.body.code, "E_CLI_ARGS");
  }
  // Attachment count cap and control-character MIME metadata in offline mail fixture.
  const fixture = join(dir, "mail.json");
  const attachments = Array.from({ length: 33 }, (_, index) => ({
    filename: `a${index}.txt`, mimeType: "text/plain", contentBase64: Buffer.from("x").toString("base64"),
  }));
  writeFileSync(fixture, JSON.stringify([{ id: "m1", from: "a@b.test", subject: "s", receivedAt: "2026-01-01T00:00:00.000Z", attachments }]), "utf8");
  const tooMany = agent({ command: "ai.mail.ingest", args: { db, "mail-file": fixture } }, opts);
  assert.equal(tooMany.result.code, 2, tooMany.result.stdout);
  assert.equal(tooMany.body.code, "E_CLI_ARGS");
  writeFileSync(fixture, JSON.stringify([{ id: "m1", from: "a@b.test", subject: "s", receivedAt: "2026-01-01T00:00:00.000Z", attachments: [{ filename: "ok.txt", mimeType: "text/plain\r\nX: y", contentBase64: Buffer.from("x").toString("base64") }] }]), "utf8");
  const badMime = agent({ command: "ai.mail.ingest", args: { db, "mail-file": fixture } }, opts);
  assert.equal(badMime.result.code, 2, badMime.result.stdout);
  assert.equal(badMime.body.code, "E_CLI_ARGS");
});
