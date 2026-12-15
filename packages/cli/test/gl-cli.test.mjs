// SPDX-License-Identifier: MIT
// Phase 4A CLI end-to-end tests: pure --agent GL flow, human mode coverage,
// fail-closed flags/keys, GnuCash bridge verbs and lazy-load discipline.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const root = resolve(pkg, "..", "..");
const bin = join(pkg, "bin", "sure-accounting.mjs");
const registerHooks = pathToFileURL(join(here, "register-lazy-hooks.mjs")).href;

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
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-gl-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("pure --agent GL flow: COA, accounts, journal lifecycle, reversal, periods, register and trial balance", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "gl.db");
  const init = agent({ command: "init", args: { db } });
  assert.equal(init.result.code, 0, init.result.stdout + init.result.stderr);
  assert.deepEqual(init.body.data.tables.length, 7);

  const catalog = agent({ command: "coa.list" });
  assert.equal(catalog.result.code, 0);
  assert.equal(catalog.body.data.count, 7);
  assert.ok(catalog.body.data.templates.some((item) => item.id === "us-small-business-gaap"));

  const applied = agent({
    command: "coa.apply",
    args: { db, template: "us-small-business-gaap" },
  });
  assert.equal(applied.result.code, 0, applied.result.stdout + applied.result.stderr);
  assert.equal(applied.body.data.templateId, "us-small-business-gaap");
  assert.ok(applied.body.data.applied >= 30);
  const replayApply = agent({
    command: "coa.apply",
    args: { db, template: "us-small-business-gaap" },
  });
  assert.equal(replayApply.body.data.applied, 0);
  assert.equal(replayApply.body.data.skipped, applied.body.data.applied);

  const group = agent({ command: "account.list", args: { db, code: "1000" } });
  assert.equal(group.body.data.count, 1);
  assert.equal(group.body.data.accounts[0].placeholder, true);

  const added = agent({
    command: "account.add",
    args: {
      db,
      code: "1990",
      name: "Petty Cash",
      type: "CASH",
      parent: "1000",
      description: "Till",
      currency: "USD",
    },
  });
  assert.equal(added.result.code, 0, added.result.stdout + added.result.stderr);
  const accountId = added.body.data.account.id;
  assert.equal(added.body.data.account.code, "1990");
  assert.equal(added.body.data.account.parentId, group.body.data.accounts[0].id);

  const updated = agent({
    command: "account.update",
    args: { db, id: accountId, name: "Petty Cash Updated", "expected-version": 1 },
  });
  assert.equal(updated.result.code, 0, updated.result.stdout + updated.result.stderr);
  assert.equal(updated.body.data.account.name, "Petty Cash Updated");
  assert.equal(updated.body.data.account.version, 2);

  const tree = agent({ command: "account.tree", args: { db } });
  assert.equal(tree.result.code, 0);
  const rootNode = tree.body.data.tree[0];
  assert.equal(rootNode.code, "0000");
  assert.ok(JSON.stringify(rootNode).includes("Petty Cash Updated"));

  const archived = agent({ command: "account.archive", args: { db, account: "1990" } });
  assert.equal(archived.result.code, 0);
  assert.equal(archived.body.data.account.archived, true);
  const listActive = agent({ command: "account.list", args: { db, code: "1990" } });
  assert.equal(listActive.body.data.count, 0);
  const listAll = agent({
    command: "account.list",
    args: { db, code: "1990", "include-archived": true },
  });
  assert.equal(listAll.body.data.count, 1);

  const archivedPost = agent({
    command: "journal.post",
    args: {
      db,
      date: "2026-01-10",
      description: "Archived account must fail",
      splits: [
        { account: "1990", debit: "1" },
        { account: "4020", credit: "1" },
      ],
    },
  });
  assert.equal(archivedPost.result.code, 1);
  assert.equal(archivedPost.body.code, "E_ACCOUNT_ARCHIVED");

  const attachmentSha = "a".repeat(64);
  const draftArgs = {
    db,
    date: "2026-01-15",
    description: "Agent sale",
    num: "A-1",
    "idempotency-key": "cli-draft-1",
    attachments: [attachmentSha],
    splits: [
      { account: "1010", debit: "250.50", memo: "deposit" },
      { account: "4020", credit: "250.50" },
    ],
  };
  const draft = agent({ command: "journal.draft", args: draftArgs });
  assert.equal(draft.result.code, 0, draft.result.stdout);
  assert.equal(draft.body.data.transaction.status, "draft");
  assert.deepEqual(draft.body.data.transaction.attachments, [attachmentSha]);
  const draftId = draft.body.data.transaction.id;
  const draftReplay = agent({ command: "journal.draft", args: draftArgs });
  assert.equal(draftReplay.body.data.transaction.id, draftId);
  assert.equal(draftReplay.body.data.transaction.version, 1);

  const approved = agent({
    command: "journal.approve",
    args: { db, id: draftId, "approved-by": "controller-1" },
  });
  assert.equal(approved.result.code, 0);
  assert.equal(approved.body.data.transaction.status, "pending_approval");

  const posted = agent({
    command: "journal.post",
    args: { db, id: draftId, "posted-by": "controller-1" },
  });
  assert.equal(posted.result.code, 0, posted.result.stdout);
  assert.equal(posted.body.data.transaction.status, "posted");
  const postOver = agent({ command: "journal.post", args: { db, id: draftId } });
  assert.equal(postOver.result.code, 1);
  assert.equal(postOver.body.code, "E_TX_IMMUTABLE");
  const editPosted = agent({
    command: "account.list",
    args: { db },
  });
  assert.equal(editPosted.result.code, 0);
  const getPosted = agent({ command: "journal.get", args: { db, id: draftId } });
  assert.equal(getPosted.body.data.transaction.status, "posted");
  assert.equal(getPosted.body.data.transaction.num, "A-1");
  assert.deepEqual(getPosted.body.data.transaction.attachments, [attachmentSha]);

  const beforeReverse = agent({ command: "journal.get", args: { db, id: draftId } });
  const reverse = agent({
    command: "journal.reverse",
    args: { db, id: draftId, "idempotency-key": "cli-rev-1" },
  });
  assert.equal(reverse.result.code, 0, reverse.result.stdout);
  assert.equal(reverse.body.data.transaction.reversesTxId, draftId);
  assert.equal(reverse.body.data.transaction.status, "posted");
  const reverseReplay = agent({
    command: "journal.reverse",
    args: { db, id: draftId, "idempotency-key": "cli-rev-1" },
  });
  assert.equal(reverseReplay.body.data.transaction.id, reverse.body.data.transaction.id);
  const originalAfterReverse = agent({ command: "journal.get", args: { db, id: draftId } });
  assert.deepEqual(originalAfterReverse.body.data.transaction, beforeReverse.body.data.transaction);

  const voidDraft = agent({
    command: "journal.draft",
    args: {
      db,
      date: "2026-01-16",
      description: "Void me",
      "idempotency-key": "cli-void-1",
      splits: [
        { account: "5100", debit: "10" },
        { account: "1010", credit: "10" },
      ],
    },
  });
  assert.equal(voidDraft.result.code, 0);
  const voided = agent({
    command: "journal.void",
    args: { db, id: voidDraft.body.data.transaction.id, actor: "bookkeeper" },
  });
  assert.equal(voided.result.code, 0);
  assert.equal(voided.body.data.transaction.status, "voided");
  const voidPosted = agent({ command: "journal.void", args: { db, id: draftId } });
  assert.equal(voidPosted.result.code, 1);
  assert.equal(voidPosted.body.code, "E_TX_IMMUTABLE");

  const list = agent({ command: "journal.list", args: { db, status: "posted" } });
  assert.equal(list.result.code, 0);
  assert.equal(list.body.data.count, 2);

  const register = agent({ command: "register", args: { db, account: "1010" } });
  assert.equal(register.result.code, 0, register.result.stdout);
  assert.equal(register.body.data.account.code, "1010");
  assert.equal(register.body.data.count, 2);
  assert.deepEqual(register.body.data.openingBalance, { num: "0", denom: "1" });
  assert.deepEqual(register.body.data.closingBalance, { num: "0", denom: "1" });
  assert.deepEqual(register.body.data.entries[0].value, { num: "501", denom: "2" });

  const trial = agent({ command: "trial-balance", args: { db } });
  assert.equal(trial.result.code, 0);
  assert.equal(trial.body.data.balanced, true);
  assert.deepEqual(trial.body.data.total, { num: "0", denom: "1" });
  assert.deepEqual(trial.body.data.totalDebit, { num: "0", denom: "1" });
  assert.equal(trial.body.data.accounts.length, 0);

  // Period lifecycle and closed-period enforcement.
  const periodOpen = agent({
    command: "period.open",
    args: { db, name: "2026-02", start: "2026-02-01", end: "2026-02-28" },
  });
  assert.equal(periodOpen.result.code, 0, periodOpen.result.stdout);
  assert.equal(periodOpen.body.data.created, true);
  const softClose = agent({
    command: "period.soft-close",
    args: { db, name: "2026-02", actor: "controller-1" },
  });
  assert.equal(softClose.result.code, 0);
  assert.equal(softClose.body.data.period.status, "soft_closed");
  const softRejected = agent({
    command: "journal.post",
    args: {
      db,
      date: "2026-02-10",
      description: "Soft closed restriction",
      splits: [
        { account: "5100", debit: "5" },
        { account: "1010", credit: "5" },
      ],
    },
  });
  assert.equal(softRejected.result.code, 1);
  assert.equal(softRejected.body.code, "E_PERIOD_CLOSED");
  const softAllowed = agent({
    command: "journal.post",
    args: {
      db,
      date: "2026-02-10",
      description: "Controller adjustment",
      role: "controller",
      splits: [
        { account: "5100", debit: "5" },
        { account: "1010", credit: "5" },
      ],
    },
  });
  assert.equal(softAllowed.result.code, 0, softAllowed.result.stdout);
  const hardClose = agent({
    command: "period.hard-close",
    args: { db, name: "2026-02", actor: "owner-1" },
  });
  assert.equal(hardClose.result.code, 0);
  assert.equal(hardClose.body.data.period.status, "hard_closed");
  const hardRejected = agent({
    command: "journal.post",
    args: {
      db,
      date: "2026-02-11",
      description: "Hard closed restriction",
      role: "controller",
      splits: [
        { account: "5100", debit: "2" },
        { account: "1010", credit: "2" },
      ],
    },
  });
  assert.equal(hardRejected.result.code, 1);
  assert.equal(hardRejected.body.code, "E_PERIOD_CLOSED");
  const periodList = agent({ command: "period.list", args: { db } });
  assert.equal(periodList.body.data.count, 1);
  assert.equal(periodList.body.data.periods[0].status, "hard_closed");
  // Reversing into a closed period fails closed even for a controller.
  const openPeriodPost = agent({
    command: "journal.post",
    args: {
      db,
      date: "2026-01-20",
      description: "Open-period entry",
      splits: [
        { account: "5100", debit: "3" },
        { account: "1010", credit: "3" },
      ],
    },
  });
  assert.equal(openPeriodPost.result.code, 0, openPeriodPost.result.stdout);
  const reverseClosed = agent({
    command: "journal.reverse",
    args: {
      db,
      id: openPeriodPost.body.data.transaction.id,
      date: "2026-02-12",
      role: "controller",
    },
  });
  assert.equal(reverseClosed.result.code, 1);
  assert.equal(reverseClosed.body.code, "E_PERIOD_CLOSED");
});

test("human mode works for every GL verb via multi-word subcommand resolution", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "human.db");
  const init = run(["init", "--db", db]);
  assert.equal(init.code, 0, init.stderr);

  const coaList = run(["coa", "list"]);
  assert.equal(coaList.code, 0, coaList.stderr);
  assert.match(coaList.stdout, /us-small-business-gaap/);
  const coaApply = run(["coa", "apply", "us-small-business-gaap", "--db", db]);
  assert.equal(coaApply.code, 0, coaApply.stderr);
  assert.match(coaApply.stdout, /applied COA template us-small-business-gaap/);
  const coaSeed = run(["coa", "seed", "us-small-business-gaap", "--db", db]);
  assert.equal(coaSeed.code, 0, coaSeed.stderr);
  assert.match(coaSeed.stdout, /0 created/);

  const add = run([
    "account", "add", "--db", db, "--code", "1991", "--name", "Human Cash",
    "--type", "CASH", "--parent", "1000", "--currency", "USD",
  ]);
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /Human Cash \[CASH\]/);
  const list = run(["account", "list", "--db", db, "--code", "1991"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /Human Cash/);
  const tree = run(["account", "tree", "--db", db]);
  assert.equal(tree.code, 0, tree.stderr);
  assert.match(tree.stdout, /Human Cash/);
  const humanAccount = agent({ command: "account.list", args: { db, code: "1991" } });
  const id = humanAccount.body.data.accounts[0].id;
  const update = run(["account", "update", "--db", db, "--id", id, "--name", "Human Cash 2"]);
  assert.equal(update.code, 0, update.stderr);
  assert.match(update.stdout, /Human Cash 2/);
  const archive = run(["account", "archive", "--db", db, "--id", id]);
  assert.equal(archive.code, 0, archive.stderr);
  assert.match(archive.stdout, /archived/);

  const draft = run([
    "journal", "draft", "--db", db, "--date", "2026-01-15", "--description", "Human draft",
    "--splits", JSON.stringify([
      { account: "1010", debit: "42.75" },
      { account: "4020", credit: "42.75" },
    ]),
  ]);
  assert.equal(draft.code, 0, draft.stderr);
  const draftId = /journal ([0-9a-f]+)/.exec(draft.stdout)?.[1];
  assert.ok(draftId);
  const get = run(["journal", "get", "--db", db, "--id", draftId]);
  assert.equal(get.code, 0, get.stderr);
  assert.match(get.stdout, /Human draft/);
  const approve = run(["journal", "approve", "--db", db, "--id", draftId, "--approved-by", "c1"]);
  assert.equal(approve.code, 0, approve.stderr);
  assert.match(approve.stdout, /pending_approval/);
  const post = run(["journal", "post", "--db", db, "--id", draftId, "--posted-by", "c1"]);
  assert.equal(post.code, 0, post.stderr);
  assert.match(post.stdout, /posted/);
  const reverse = run([
    "journal", "reverse", "--db", db, "--id", draftId, "--idempotency-key", "human-rev",
  ]);
  assert.equal(reverse.code, 0, reverse.stderr);
  assert.match(reverse.stdout, /Reversal of Human draft/);
  const draft2 = run([
    "journal", "draft", "--db", db, "--date", "2026-01-16", "--description", "Void draft",
    "--splits", JSON.stringify([
      { account: "1010", debit: "1" },
      { account: "4020", credit: "1" },
    ]),
  ]);
  assert.equal(draft2.code, 0, draft2.stderr);
  const draft2Id = /journal ([0-9a-f]+)/.exec(draft2.stdout)?.[1];
  const voided = run(["journal", "void", "--db", db, "--id", draft2Id]);
  assert.equal(voided.code, 0, voided.stderr);
  assert.match(voided.stdout, /voided/);
  const journalList = run(["journal", "list", "--db", db]);
  assert.equal(journalList.code, 0, journalList.stderr);
  assert.match(journalList.stdout, /Human draft/);

  const register = run(["register", "1010", "--db", db]);
  assert.equal(register.code, 0, register.stderr);
  assert.match(register.stdout, /register 1010 Business Checking/);
  assert.match(register.stdout, /closing 0\/1/);

  const trial = run(["trial-balance", "--db", db]);
  assert.equal(trial.code, 0, trial.stderr);
  assert.match(trial.stdout, /BALANCED/);

  const periodOpen = run([
    "period", "open", "--db", db, "--name", "2026-01", "--start", "2026-01-01", "--end", "2026-01-31",
  ]);
  assert.equal(periodOpen.code, 0, periodOpen.stderr);
  assert.match(periodOpen.stdout, /\[open\]/);
  const periodList = run(["period", "list", "--db", db]);
  assert.equal(periodList.code, 0, periodList.stderr);
  assert.match(periodList.stdout, /2026-01/);
  const periodClose = run([
    "period", "close", "--db", db, "--name", "2026-01", "--mode", "soft_closed",
  ]);
  assert.equal(periodClose.code, 0, periodClose.stderr);
  assert.match(periodClose.stdout, /soft_closed/);
  const periodHard = run([
    "period", "hard-close", "--db", db, "--name", "2026-01",
  ]);
  assert.equal(periodHard.code, 0, periodHard.stderr);
  assert.match(periodHard.stdout, /hard_closed/);
});

test("--agent fails closed on unknown flags/keys and invalid nested payloads for new verbs", (t) => {
  const dir = tempDir(t);
  const db = join(dir, "failclosed.db");
  const init = agent({ command: "init", args: { db } });
  assert.equal(init.result.code, 0);
  const apply = agent({ command: "coa.apply", args: { db, template: "us-small-business-gaap" } });
  assert.equal(apply.result.code, 0);

  const cases = [
    { command: "coa.list", args: { bogus: true } },
    { command: "coa.apply", args: { db, template: "us-small-business-gaap", extraFlag: "x" } },
    { command: "account.list", args: { db, name: "wrong-command-flag" } },
    { command: "journal.post", args: { db, date: "2026-01-10", splits: [
      { account: "1010", debit: "1", mystery: "x" },
      { account: "4020", credit: "1" },
    ] } },
    { command: "journal.post", args: { db, date: "2026-01-10", splits: [
      { account: "1010", debit: "1", credit: "1" },
      { account: "4020", credit: "1" },
    ] } },
    { command: "journal.draft", args: { db, date: "2026-01-10", splits: "[{" } },
    { command: "journal.draft", args: { db, date: "2026-01-10", attachments: ["not-a-sha"], splits: [
      { account: "1010", debit: "1" },
      { account: "4020", credit: "1" },
    ] } },
    { command: "account.add", args: { db, code: "2000", name: "Missing Type" } },
    { command: "account.add", args: { db, code: "2000", name: "Bad Type", type: "NOT_A_TYPE" } },
    { command: "register", args: { db } },
    { command: "period.close", args: { db, name: "missing", mode: "bogus-mode" } },
    { command: "trial-balance", args: { db, "as-of": "not-a-date" } },
    { command: "gnucash.export", args: { db } },
  ];
  for (const envelope of cases) {
    const { result, body } = agent(envelope);
    assert.equal(result.code, 2, `${JSON.stringify(envelope)} -> ${result.stdout}${result.stderr}`);
    assert.equal(body.ok, false);
    assert.equal(body.code, "E_CLI_ARGS", JSON.stringify(envelope));
  }
  const badHuman = run(["account", "list", "--db", db, "--bogus", "x"]);
  assert.equal(badHuman.code, 2);
  assert.match(badHuman.stderr, /E_CLI_ARGS/);
  const wrongHumanFlag = run(["coa", "list", "--file", "x"]);
  assert.equal(wrongHumanFlag.code, 2);
  assert.match(wrongHumanFlag.stderr, /E_CLI_ARGS/);
  const typoHuman = run(["journal", "post", "--db", db, "--dat", "2026-01-10"]);
  assert.equal(typoHuman.code, 2);
  assert.match(typoHuman.stderr, /E_CLI_ARGS/);
});

test("GnuCash CLI export/import is lazy-loaded on demand and roundtrips via --agent", (t) => {
  const dir = tempDir(t);
  const src = join(dir, "src.db");
  const dst = join(dir, "dst.db");
  const file = join(dir, "bridge.gnucash");
  assert.equal(agent({ command: "init", args: { db: src } }).result.code, 0);
  assert.equal(
    agent({ command: "coa.apply", args: { db: src, template: "us-saas-tech" } }).result.code,
    0,
  );
  assert.equal(
    agent({
      command: "journal.post",
      args: {
        db: src,
        date: "2026-01-20",
        description: "Bridge sale",
        splits: [
          { account: "1010", debit: "99.99" },
          { account: "4010", credit: "99.99" },
        ],
      },
    }).result.code,
    0,
  );
  const exported = agent({
    command: "gnucash.export",
    args: { db: src, file, format: "xml" },
  });
  assert.equal(exported.result.code, 0, exported.result.stdout + exported.result.stderr);
  assert.equal(exported.body.data.format, "xml");
  assert.equal(existsSync(file), true);
  assert.equal(agent({ command: "init", args: { db: dst } }).result.code, 0);
  const imported = agent({
    command: "gnucash.import",
    args: { db: dst, file },
  });
  assert.equal(imported.result.code, 0, imported.result.stdout + imported.result.stderr);
  assert.equal(imported.body.data.format, "xml");
  assert.equal(imported.body.data.transactionsCreated, 1);
  const trial = agent({ command: "trial-balance", args: { db: dst } });
  assert.equal(trial.result.code, 0);
  assert.equal(trial.body.data.balanced, true);
  const cash = trial.body.data.accounts.find((account) => account.code === "1010");
  assert.deepEqual(cash.balance, { num: "9999", denom: "100" });

  // Lazy discipline: default/GL commands run with the GnuCash bridge blocked;
  // only the gnucash.* verb triggers loading it.
  function runWithBlocker(args) {
    const result = spawnSync(process.execPath, ["--import", registerHooks, bin, ...args], {
      encoding: "utf8",
      env: { ...process.env, SURE_ACCOUNTING_DATA_DIR: dir },
      timeout: 60_000,
    });
    return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }
  const coaList = runWithBlocker(["--agent", '{"command":"coa.list"}']);
  assert.equal(coaList.code, 0, coaList.stdout + coaList.stderr);
  const trialBlocked = runWithBlocker([
    "--agent",
    JSON.stringify({ command: "trial-balance", args: { db: dst } }),
  ]);
  assert.equal(trialBlocked.code, 0, trialBlocked.stdout + trialBlocked.stderr);
  const gnucashBlocked = runWithBlocker([
    "--agent",
    JSON.stringify({ command: "gnucash.export", args: { db: src, file: join(dir, "blocked.gnucash") } }),
  ]);
  assert.notEqual(gnucashBlocked.code, 0);
  assert.match(gnucashBlocked.stdout + gnucashBlocked.stderr, /E_LAZY_IMPORT_FORBIDDEN/);
});
