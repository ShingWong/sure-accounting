// SPDX-License-Identifier: MIT
// Phase 4A CLI remediation regressions: boolean flags, fail-closed args,
// secrets canonicalization, RBAC/auth/session enforcement and export safety.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createAccountingAuth,
  openDriver,
} from "@shing.wong/sure-accounting-host-node";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    input: options.input,
    env: {
      ...process.env,
      SURE_ACCOUNTING_DATA_DIR: options.dataDir ?? join(tmpdir(), "sure-accounting-no-data"),
      ...(options.env ?? {}),
    },
    cwd: options.cwd ?? root,
    timeout: 60_000,
  });
  return {
    code: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function parseAgent(result) {
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1, `expected one JSON line, got: ${result.stdout}${result.stderr}`);
  return JSON.parse(lines[0]);
}

function agent(envelope, options = {}) {
  const result = run(["--agent", JSON.stringify(envelope)], options);
  return { result, body: parseAgent(result) };
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-p4a-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("REV-ACC-4A-014 / 015: boolean flags, fail-closed args, positionals and canonical secrets", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "flags.db");
  assert.equal(agent({ command: "init", args: { db } }).result.code, 0);
  const added = agent({
    command: "account.add",
    args: { db, code: "7001", name: "Placeholder Account", type: "ASSET", placeholder: true },
  });
  assert.equal(added.result.code, 0, added.result.stdout + added.result.stderr);
  const accountId = added.body.data.account.id;
  assert.equal(added.body.data.account.placeholder, true);

  // Human --bool=false must set false, not true.
  const humanFalse = run([
    "account",
    "update",
    "--db",
    db,
    "--id",
    accountId,
    "--placeholder=false",
  ]);
  assert.equal(humanFalse.code, 0, humanFalse.stderr);
  let listed = agent({ command: "account.list", args: { db, code: "7001" } });
  assert.equal(listed.body.data.accounts[0].placeholder, false);

  // --agent retains explicit boolean false values.
  const agentTrue = agent({
    command: "account.update",
    args: { db, id: accountId, placeholder: true },
  });
  assert.equal(agentTrue.result.code, 0, agentTrue.result.stdout);
  const agentFalse = agent({
    command: "account.update",
    args: { db, id: accountId, placeholder: false },
  });
  assert.equal(agentFalse.result.code, 0, agentFalse.result.stdout);
  listed = agent({ command: "account.list", args: { db, code: "7001" } });
  assert.equal(listed.body.data.accounts[0].placeholder, false);
  const invalidBool = run([
    "account",
    "update",
    "--db",
    db,
    "--id",
    accountId,
    "--placeholder=maybe",
  ]);
  assert.equal(invalidBool.code, 2);
  assert.match(invalidBool.stderr, /E_CLI_ARGS/);

  // --agent boolean flags reject strings instead of silently running live.
  const stringBool = agent({
    command: "gnucash.import",
    args: { db, file: join(dir, "missing.gnucash"), "dry-run": "true" },
  });
  assert.equal(stringBool.result.code, 2);
  assert.equal(stringBool.body.code, "E_CLI_ARGS");

  // Non-object args reject with E_CLI_AGENT.
  for (const args of [["x"], "text", null]) {
    const bad = agent({ command: "doctor", args });
    assert.equal(bad.result.code, 2, JSON.stringify(args));
    assert.equal(bad.body.code, "E_CLI_AGENT");
  }

  // Unexpected positionals and single-dash flags fail closed.
  const extraHuman = run(["account", "list", "--db", db, "extra"]);
  assert.equal(extraHuman.code, 2);
  assert.match(extraHuman.stderr, /E_CLI_ARGS/);
  const extraAgent = agent({
    command: "account.list",
    args: { db, positional: ["extra"] },
  });
  assert.equal(extraAgent.result.code, 2);
  assert.equal(extraAgent.body.code, "E_CLI_ARGS");
  const singleDash = run(["account", "list", "--db", db, "-n"]);
  assert.equal(singleDash.code, 2);
  assert.match(singleDash.stderr, /E_CLI_ARGS/);

  // Canonical secret keys (underscore/dash/case variants) rejected in argv.
  const secretCases = [
    { args: ["--API_KEY", "x"] },
    { args: ["--Password=x"] },
    { args: ["--session-token", "x"] },
  ];
  for (const item of secretCases) {
    const result = run(item.args);
    assert.equal(result.code, 2, item.args.join(" "));
    assert.match(result.stderr, /E_CLI_AGENT/);
  }
  const agentSecret = agent({
    command: "doctor",
    args: { API_KEY: "x" },
  });
  assert.equal(agentSecret.result.code, 2);
  assert.equal(agentSecret.body.code, "E_CLI_AGENT");
  const structuredAgentSecret = agent({
    command: "journal.draft",
    args: {
      db,
      splits: JSON.stringify({ password: "x" }),
    },
  });
  assert.equal(structuredAgentSecret.result.code, 2);
  assert.equal(structuredAgentSecret.body.code, "E_CLI_AGENT");
  const structuredHumanSecret = run([
    "journal",
    "draft",
    "--db",
    db,
    "--splits",
    '{"password":"x"}',
  ]);
  assert.equal(structuredHumanSecret.code, 2);
  assert.match(structuredHumanSecret.stderr, /E_CLI_AGENT/);
});

test("REV-ACC-4A-006 simple mode: role validation, protected hard_closed reopen, expectedVersion and export same-path guard", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "simple.db");
  assert.equal(agent({ command: "init", args: { db } }).result.code, 0);
  assert.equal(
    agent({ command: "coa.apply", args: { db, template: "us-small-business-gaap" } }).result.code,
    0,
  );
  const opened = agent({
    command: "period.open",
    args: { db, name: "2026-05", start: "2026-05-01", end: "2026-05-31" },
  });
  assert.equal(opened.result.code, 0, opened.result.stdout);
  const closed = agent({
    command: "period.hard-close",
    args: { db, name: "2026-05" },
  });
  assert.equal(closed.result.code, 0, closed.result.stdout);

  const reopenWithoutRole = agent({
    command: "period.open",
    args: { db, name: "2026-05", start: "2026-05-01", end: "2026-05-31", reopen: true },
  });
  assert.equal(reopenWithoutRole.result.code, 3);
  assert.equal(reopenWithoutRole.body.code, "E_AUTH_DENIED");
  const reopenBookkeeper = agent({
    command: "period.open",
    args: {
      db,
      name: "2026-05",
      start: "2026-05-01",
      end: "2026-05-31",
      reopen: true,
      role: "bookkeeper",
    },
  });
  assert.equal(reopenBookkeeper.result.code, 3);
  assert.equal(reopenBookkeeper.body.code, "E_AUTH_DENIED");
  const reopenController = agent({
    command: "period.open",
    args: {
      db,
      name: "2026-05",
      start: "2026-05-01",
      end: "2026-05-31",
      reopen: true,
      role: "controller",
    },
  });
  assert.equal(reopenController.result.code, 0, reopenController.result.stdout);
  assert.equal(reopenController.body.data.period.status, "open");

  const bogusRole = agent({
    command: "period.open",
    args: {
      db,
      name: "2026-06",
      start: "2026-06-01",
      end: "2026-06-30",
      role: "hacker",
    },
  });
  assert.equal(bogusRole.result.code, 2);
  assert.equal(bogusRole.body.code, "E_CLI_ARGS");

  // expectedVersion pass-through conflicts with exit code 4.
  const draft = agent({
    command: "journal.draft",
    args: {
      db,
      date: "2026-01-15",
      description: "Versioned draft",
      splits: [
        { account: "1010", debit: "12" },
        { account: "4020", credit: "12" },
      ],
    },
  });
  assert.equal(draft.result.code, 0, draft.result.stdout);
  const stalePost = agent({
    command: "journal.post",
    args: { db, id: draft.body.data.transaction.id, "expected-version": 99 },
  });
  assert.equal(stalePost.result.code, 4);
  assert.equal(stalePost.body.code, "E_CONFLICT");

  // Export must never overwrite the active ledger database.
  const samePath = agent({
    command: "gnucash.export",
    args: { db, file: db, format: "sqlite" },
  });
  assert.equal(samePath.result.code, 2);
  assert.equal(samePath.body.code, "E_CLI_ARGS");
  assert.equal(existsSync(db), true);
  const status = agent({ command: "db.status", args: { db } });
  assert.equal(status.result.code, 0);
});

test("REV-ACC-4A-006 auth mode: verified session token, spoof rejection, RBAC/SoD and period reopen", async (t) => {
  const dir = tempDir(t);
  const db = join(dir, "auth.db");
  const init = agent({ command: "init", args: { db, auth: true } });
  assert.equal(init.result.code, 0, init.result.stdout + init.result.stderr);

  const setupDriver = await openDriver({ engine: "sqlite", path: db });
  let bookkeeperToken;
  let controllerToken;
  let agentToken;
  try {
    const auth = await createAccountingAuth({ driver: setupDriver });
    const password = `Pw-${randomBytes(18).toString("hex")}`;
    const bookkeeper = await auth.register(
      `bk-${randomBytes(4).toString("hex")}@example.test`,
      password,
    );
    const controller = await auth.register(
      `ctrl-${randomBytes(4).toString("hex")}@example.test`,
      password,
    );
    const agentUser = await auth.register(
      `agent-${randomBytes(4).toString("hex")}@example.test`,
      password,
    );
    await auth.assignRole({ companyId: "default", userId: bookkeeper.identity.id, role: "bookkeeper" });
    await auth.assignRole({ companyId: "default", userId: controller.identity.id, role: "controller" });
    await auth.assignRole({ companyId: "default", userId: agentUser.identity.id, role: "agent_scoped" });
    bookkeeperToken = (await auth.login(bookkeeper.identity.metadata.email, password)).token;
    controllerToken = (await auth.login(controller.identity.metadata.email, password)).token;
    agentToken = (await auth.login(agentUser.identity.metadata.email, password)).token;
  } finally {
    await setupDriver.close();
  }

  const controllerEnv = { SURE_ACCOUNTING_SESSION_TOKEN: controllerToken };
  const bookkeeperEnv = { SURE_ACCOUNTING_SESSION_TOKEN: bookkeeperToken };
  const agentEnv = { SURE_ACCOUNTING_SESSION_TOKEN: agentToken };

  // No session token -> unauthenticated exit 3.
  const noToken = agent({
    command: "coa.apply",
    args: { db, template: "us-small-business-gaap" },
  });
  assert.equal(noToken.result.code, 3);
  assert.equal(noToken.body.code, "E_AUTH_UNAUTHENTICATED");

  // Controller can apply COA, but self-asserted --role is rejected.
  const spoof = agent(
    {
      command: "account.add",
      args: { db, code: "1999", name: "Spoof", type: "ASSET", role: "controller" },
    },
    { env: bookkeeperEnv },
  );
  assert.equal(spoof.result.code, 3);
  assert.equal(spoof.body.code, "E_AUTH_DENIED");
  const applied = agent(
    { command: "coa.apply", args: { db, template: "us-small-business-gaap" } },
    { env: controllerEnv },
  );
  assert.equal(applied.result.code, 0, applied.result.stdout);

  // Bookkeeper drafts; controller approves and posts.
  const draft = agent(
    {
      command: "journal.draft",
      args: {
        db,
        date: "2026-01-15",
        description: "Auth draft",
        splits: [
          { account: "1010", debit: "10" },
          { account: "4020", credit: "10" },
        ],
      },
    },
    { env: bookkeeperEnv },
  );
  assert.equal(draft.result.code, 0, draft.result.stdout);
  const draftId = draft.body.data.transaction.id;

  // Self-asserted --actor is rejected.
  const spoofActor = agent(
    { command: "journal.void", args: { db, id: draftId, actor: "someone" } },
    { env: bookkeeperEnv },
  );
  assert.equal(spoofActor.result.code, 3);
  assert.equal(spoofActor.body.code, "E_AUTH_DENIED");

  // Controller cannot approve its own draft (SoD).
  const ownDraft = agent(
    {
      command: "journal.draft",
      args: {
        db,
        date: "2026-01-16",
        description: "Controller own draft",
        splits: [
          { account: "1010", debit: "3" },
          { account: "4020", credit: "3" },
        ],
      },
    },
    { env: controllerEnv },
  );
  assert.equal(ownDraft.result.code, 0, ownDraft.result.stdout);
  const ownApprove = agent(
    { command: "journal.approve", args: { db, id: ownDraft.body.data.transaction.id } },
    { env: controllerEnv },
  );
  assert.equal(ownApprove.result.code, 3);
  assert.equal(ownApprove.body.code, "E_AUTH_DENIED");

  const approved = agent(
    { command: "journal.approve", args: { db, id: draftId, "expected-version": 1 } },
    { env: controllerEnv },
  );
  assert.equal(approved.result.code, 0, approved.result.stdout);
  assert.equal(approved.body.data.transaction.approvedBy.length > 0, true);

  // Scoped agent cannot post.
  const agentPost = agent(
    { command: "journal.post", args: { db, id: draftId } },
    { env: agentEnv },
  );
  assert.equal(agentPost.result.code, 3);
  assert.equal(agentPost.body.code, "E_AUTH_DENIED");

  const posted = agent(
    { command: "journal.post", args: { db, id: draftId } },
    { env: controllerEnv },
  );
  assert.equal(posted.result.code, 0, posted.result.stdout);
  assert.equal(posted.body.data.transaction.status, "posted");

  // Session token supplied via stdin works for --agent -.
  const stdinDraft = run(["--agent", "-"], {
    input: JSON.stringify({
      command: "journal.draft",
      args: {
        db,
        date: "2026-01-17",
        description: "Stdin token draft",
        token: bookkeeperToken,
        splits: [
          { account: "1010", debit: "4" },
          { account: "4020", credit: "4" },
        ],
      },
    }),
  });
  assert.equal(stdinDraft.code, 0, stdinDraft.stdout + stdinDraft.stderr);
  assert.equal(parseAgent(stdinDraft).data.transaction.status, "draft");

  // Secret token in argv envelope is rejected.
  const argvToken = agent({
    command: "journal.list",
    args: { db, token: bookkeeperToken },
  });
  assert.equal(argvToken.result.code, 2);
  assert.equal(argvToken.body.code, "E_CLI_AGENT");

  // Period reopen enforcement in auth mode.
  const period = agent(
    {
      command: "period.open",
      args: { db, name: "2026-07", start: "2026-07-01", end: "2026-07-31" },
    },
    { env: controllerEnv },
  );
  assert.equal(period.result.code, 0, period.result.stdout);
  const hardClose = agent(
    { command: "period.hard-close", args: { db, name: "2026-07" } },
    { env: controllerEnv },
  );
  assert.equal(hardClose.result.code, 0, hardClose.result.stdout);
  const agentReopen = agent(
    {
      command: "period.open",
      args: {
        db,
        name: "2026-07",
        start: "2026-07-01",
        end: "2026-07-31",
        reopen: true,
      },
    },
    { env: agentEnv },
  );
  assert.equal(agentReopen.result.code, 3);
  assert.equal(agentReopen.body.code, "E_AUTH_DENIED");
  const controllerReopen = agent(
    {
      command: "period.open",
      args: {
        db,
        name: "2026-07",
        start: "2026-07-01",
        end: "2026-07-31",
        reopen: true,
      },
    },
    { env: controllerEnv },
  );
  assert.equal(controllerReopen.result.code, 0, controllerReopen.result.stdout);
  assert.equal(controllerReopen.body.data.period.status, "open");
});
