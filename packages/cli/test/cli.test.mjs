// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CLI_VERSION, COMMAND_SCHEMA } from "../dist/index.js";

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
  assert.equal(lines.length, 1, `expected one JSON line, got: ${result.stdout}`);
  return JSON.parse(lines[0]);
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openSqlite(path) {
  return import("node:sqlite").then(({ DatabaseSync }) => new DatabaseSync(path));
}

test("--agent doctor returns a single JSON envelope with zero-I/O core facts", (t) => {
  const dir = tempDir(t);
  const result = run(["--agent", '{"command":"doctor"}'], { dataDir: dir });
  assert.equal(result.code, 0, result.stderr);
  const body = parseAgent(result);
  assert.equal(body.ok, true);
  assert.equal(body.command, "doctor");
  assert.equal(body.meta.version, CLI_VERSION);
  assert.equal(body.data.core.abiVersion, 1);
  assert.equal(body.data.core.imports, 0);
  assert.equal(body.data.core.zeroIo, true);
  assert.equal(body.data.core.pingOk, true);
  assert.equal(body.data.checks.coreZeroIo, true);
  assert.equal(body.data.checks.ping, true);
  assert.equal(body.data.database.exists, false);
});

test("human doctor and --version/--help work", (t) => {
  const dir = tempDir(t);
  const doctor = run(["doctor"], { dataDir: dir });
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.match(doctor.stdout, /core\.wasm ABI 1/);
  assert.match(doctor.stdout, /zero-I\/O: yes/);
  const version = run(["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), `sure-accounting ${CLI_VERSION}`);
  const help = run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--agent/);
  assert.match(help.stdout, /db migrate/);
});

test("serve is a human-only long-running command", () => {
  const result = run(["--agent", JSON.stringify({ command: "serve" })]);
  assert.equal(result.code, 2);
  const body = parseAgent(result);
  assert.equal(body.ok, false);
  assert.equal(body.code, "E_CLI_UNSUPPORTED");
});

test("help.schema exposes the command catalog and envelope contract", (t) => {
  const result = run(["--agent", '{"command":"help.schema"}']);
  assert.equal(result.code, 0);
  const body = parseAgent(result);
  assert.equal(body.ok, true);
  assert.equal(body.command, "help.schema");
  assert.deepEqual(Object.keys(body.data.commands).sort(), Object.keys(COMMAND_SCHEMA).sort());
  assert.deepEqual(body.data.envelope.forms, ["--agent '<json>'", "--agent -", "--agent-stdin"]);
  assert.ok(body.data.envelope.secretFieldsRejectedInArgv.includes("password"));
  assert.equal(body.data.exitCodes["4"], "concurrency conflict (409) or active resource lock held by another actor");
  const alias = run(["--agent", '{"command":"schema"}']);
  assert.equal(alias.code, 0);
  assert.equal(parseAgent(alias).command, "help.schema");
});

test("--agent rejects malformed envelopes, unknown commands and secrets in argv", () => {
  const cases = [
    { args: ["--agent"], code: "E_CLI_AGENT" },
    { args: ["--agent", "{"], code: "E_CLI_AGENT" },
    { args: ["--agent", "null"], code: "E_CLI_AGENT" },
    { args: ["--agent", "[]"], code: "E_CLI_AGENT" },
    { args: ["--agent", '{"command":""}'], code: "E_CLI_AGENT" },
    { args: ["--agent", '{"command":"nope"}'], code: "E_CLI_UNSUPPORTED" },
    { args: ["--agent", '{"command":"doctor"}', "extra"], code: "E_CLI_AGENT" },
    { args: ["--agent-stdin", "extra"], code: "E_CLI_AGENT" },
    { args: ["--agent", '{"command":"doctor","password":"hunter2"}'], code: "E_CLI_AGENT" },
    { args: ["--agent", '{"command":"doctor","args":{"apiKey":"k"}}'], code: "E_CLI_AGENT" },
    { args: ["--agent", '{"command":"doctor","args":{"totpSecret":"T"}}'], code: "E_CLI_AGENT" },
    { args: ["--agent", '{"command":"doctor","args":{"secretKey":"S"}}'], code: "E_CLI_AGENT" },
  ];
  for (const item of cases) {
    const result = run(item.args);
    assert.equal(result.code, 2, `${item.args.join(" ")} -> ${result.stdout}${result.stderr}`);
    const body = parseAgent(result);
    assert.equal(body.ok, false);
    assert.equal(body.code, item.code, item.args.join(" "));
    assert.equal(typeof body.error, "string");
    assert.equal(body.meta.version, CLI_VERSION);
  }
  const emptyStdin = run(["--agent", "-"], { input: "" });
  assert.equal(emptyStdin.code, 2);
  assert.equal(parseAgent(emptyStdin).code, "E_CLI_AGENT");
  const humanSecret = run(["--password", "x"]);
  assert.equal(humanSecret.code, 2);
  assert.match(humanSecret.stderr, /E_CLI_AGENT/);
});

test("--agent fails closed on unknown/typo keys and nested argv secrets", () => {
  const typo = run([
    "--agent",
    JSON.stringify({ command: "init", args: { db: join(tmpdir(), "never-used.db"), baseCurency: "EUR" } }),
  ]);
  assert.equal(typo.code, 2, typo.stdout + typo.stderr);
  const typoBody = parseAgent(typo);
  assert.equal(typoBody.ok, false);
  assert.equal(typoBody.code, "E_CLI_ARGS");
  assert.match(typoBody.error, /baseCurency/);

  const topLevelTypo = run(["--agent", JSON.stringify({ command: "doctor", bogusFlag: true })]);
  assert.equal(topLevelTypo.code, 2);
  assert.equal(parseAgent(topLevelTypo).code, "E_CLI_ARGS");

  const nestedSecretCases = [
    { command: "doctor", args: { nested: { apiKey: "k" } } },
    { command: "doctor", args: { items: [{ password: "x" }] } },
    { command: "doctor", nested: { secretKey: "S" } },
  ];
  for (const envelope of nestedSecretCases) {
    const result = run(["--agent", JSON.stringify(envelope)]);
    assert.equal(result.code, 2, result.stdout + result.stderr);
    const body = parseAgent(result);
    assert.equal(body.ok, false);
    assert.equal(body.code, "E_CLI_AGENT");
    assert.match(body.error, /secret field/);
  }
});

test("--agent - and --agent-stdin read the envelope from stdin", (t) => {
  const dir = tempDir(t);
  const envelope = JSON.stringify({ command: "doctor" });
  for (const args of [["--agent", "-"], ["--agent-stdin"]]) {
    const result = run(args, { input: envelope, dataDir: dir });
    assert.equal(result.code, 0, result.stderr);
    const body = parseAgent(result);
    assert.equal(body.ok, true);
    assert.equal(body.command, "doctor");
  }
  const secretField = ["pass", "word"].join("");
  const stdinSecret = JSON.stringify({ command: "doctor", args: { [secretField]: "not-argv" } });
  const piped = run(["--agent", "-"], { input: stdinSecret, dataDir: dir });
  assert.equal(piped.code, 0, piped.stdout);
  assert.equal(parseAgent(piped).ok, true);
});

test("init simple default creates the 7-table Core GL SQLite profile only", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "nested", "accounting.db");
  const result = run([
    "--agent",
    JSON.stringify({
      command: "init",
      args: { db: dbPath, "book-name": "Simple Book", "base-currency": "eur" },
    }),
  ]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const body = parseAgent(result);
  assert.equal(body.ok, true);
  assert.equal(body.data.engine, "sqlite");
  assert.equal(body.data.schemaVersion, 1);
  assert.deepEqual(body.data.modules, ["core"]);
  assert.equal(body.data.tableCount, 7);
  assert.deepEqual(body.data.tables, [
    "books",
    "commodities",
    "accounts",
    "accounting_periods",
    "transactions",
    "splits",
    "metadata_slots",
  ]);
  assert.equal(body.data.bookName, "Simple Book");
  assert.equal(body.data.baseCurrency, "EUR");
  assert.equal(body.data.seeded, true);
  assert.equal(existsSync(dbPath), true);

  const db = await openSqlite(dbPath);
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.deepEqual(tables, [...body.data.tables].sort());
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM books").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM commodities").get().n, 1);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 1);
    for (const absent of [
      "companies",
      "users",
      "sessions",
      "resource_locks",
      "sure_state_sessions",
      "sure_state_leases",
      "worm_archives",
      "ai_proposals",
    ]) {
      assert.equal(tables.includes(absent), false);
    }
  } finally {
    db.close();
  }

  // Human init output
  const dir2 = tempDir(t);
  const humanDb = join(dir2, "human.db");
  const human = run(["init", "--db", humanDb]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /initialised sqlite database/);
  assert.match(human.stdout, /7 tables/);
  assert.equal(existsSync(humanDb), true);
});

test("init opt-in modules, db status and db migrate", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "optin.db");
  const init = run([
    "--agent",
    JSON.stringify({ command: "init", args: { db: dbPath, auth: true, worm: true, "multi-company": true } }),
  ]);
  assert.equal(init.code, 0, init.stdout + init.stderr);
  const body = parseAgent(init);
  assert.ok(body.data.modules.includes("core"));
  assert.ok(body.data.modules.includes("auth"));
  assert.ok(body.data.modules.includes("worm"));
  assert.ok(body.data.modules.includes("multi-company"));
  assert.ok(body.data.tables.includes("users"));
  assert.ok(body.data.tables.includes("worm_archives"));
  assert.ok(body.data.tables.includes("companies"));

  const status = run(["--agent", JSON.stringify({ command: "db.status", args: { db: dbPath } })]);
  assert.equal(status.code, 0, status.stdout);
  const statusBody = parseAgent(status);
  assert.equal(statusBody.data.exists, true);
  assert.equal(statusBody.data.schemaVersion, 1);
  assert.equal(statusBody.data.tableCount, 7);
  assert.deepEqual(statusBody.data.expectedTables, [
    "books",
    "commodities",
    "accounts",
    "accounting_periods",
    "transactions",
    "splits",
    "metadata_slots",
  ]);
  assert.equal(statusBody.data.actualTableCount > 7, true);
  assert.equal(statusBody.data.actualTables.length, statusBody.data.actualTableCount);
  assert.ok(statusBody.data.actualTables.includes("users"));
  assert.ok(statusBody.data.actualTables.includes("companies"));
  assert.ok(statusBody.data.unexpectedTables.includes("users"));
  assert.deepEqual(statusBody.data.missingTables, []);

  const missing = run(["--agent", JSON.stringify({ command: "db.status", args: { db: join(dir, "missing.db") } })]);
  assert.equal(missing.code, 0);
  assert.equal(parseAgent(missing).data.exists, false);

  const migrate = run(["--agent", JSON.stringify({ command: "db.migrate", args: { db: dbPath, profile: "all" } })]);
  assert.equal(migrate.code, 0, migrate.stdout);
  const migrateBody = parseAgent(migrate);
  assert.equal(migrateBody.data.tableCount, 38);
  assert.ok(migrateBody.data.tables.includes("ai_proposals"));
  // idempotent second migrate
  const migrateAgain = run(["--agent", JSON.stringify({ command: "db.migrate", args: { db: dbPath, profile: "all" } })]);
  assert.equal(migrateAgain.code, 0);

  // doctor with an explicit existing db reports schema health
  const doctor = run(["--agent", JSON.stringify({ command: "doctor", args: { db: dbPath } })]);
  assert.equal(doctor.code, 0, doctor.stdout);
  const doctorBody = parseAgent(doctor);
  assert.equal(doctorBody.data.database.exists, true);
  assert.equal(doctorBody.data.database.schemaVersion, 1);

  const badProfile = run(["--agent", JSON.stringify({ command: "init", args: { db: join(dir, "x.db"), profile: "bogus" } })]);
  assert.equal(badProfile.code, 2);
  assert.equal(parseAgent(badProfile).code, "E_CLI_ARGS");
  const badCurrency = run(["--agent", JSON.stringify({ command: "init", args: { db: join(dir, "y.db"), "base-currency": "US" } })]);
  assert.equal(badCurrency.code, 2);
  assert.equal(parseAgent(badCurrency).code, "E_CLI_ARGS");
  const badEngine = run(["--agent", JSON.stringify({ command: "init", args: { db: join(dir, "z.db"), engine: "oracle" } })]);
  assert.equal(badEngine.code, 2);
  assert.equal(parseAgent(badEngine).code, "E_CLI_ARGS");
});

test("db.status reports actual introspected tables alongside expected tables", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "status.db");
  const init = run(["--agent", JSON.stringify({ command: "init", args: { db: dbPath } })]);
  assert.equal(init.code, 0, init.stdout + init.stderr);
  const expectedBody = parseAgent(init);

  const before = run([
    "--agent",
    JSON.stringify({ command: "db.status", args: { db: dbPath, profile: "all" } }),
  ]);
  assert.equal(before.code, 0, before.stdout + before.stderr);
  const beforeBody = parseAgent(before);
  assert.equal(beforeBody.data.expectedTables.length, 38);
  assert.equal(beforeBody.data.actualTableCount, 7);
  assert.deepEqual([...beforeBody.data.actualTables].sort(), [...expectedBody.data.tables].sort());
  assert.equal(beforeBody.data.missingTables.length, 31);
  assert.ok(beforeBody.data.missingTables.includes("ai_proposals"));
  assert.deepEqual(beforeBody.data.unexpectedTables, []);

  const db = await openSqlite(dbPath);
  try {
    db.exec("CREATE TABLE stray_table (id TEXT PRIMARY KEY)");
  } finally {
    db.close();
  }
  const after = run([
    "--agent",
    JSON.stringify({ command: "db.status", args: { db: dbPath, profile: "all" } }),
  ]);
  assert.equal(after.code, 0, after.stdout + after.stderr);
  const afterBody = parseAgent(after);
  assert.equal(afterBody.data.actualTableCount, 8);
  assert.ok(afterBody.data.actualTables.includes("stray_table"));
  assert.deepEqual(afterBody.data.unexpectedTables, ["stray_table"]);
  assert.ok(afterBody.data.tables.includes("ai_proposals"));
  assert.equal(afterBody.data.tables.includes("stray_table"), false);
});

test("lazy-import discipline: default doctor/init/status load zero opt-in modules", (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "lazy.db");
  function runWithBlocker(args) {
    const result = spawnSync(process.execPath, ["--import", registerHooks, bin, ...args], {
      encoding: "utf8",
      env: { ...process.env, SURE_ACCOUNTING_DATA_DIR: dir },
      timeout: 60_000,
    });
    return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }
  const doctor = runWithBlocker(["--agent", '{"command":"doctor"}']);
  assert.equal(doctor.code, 0, doctor.stderr + doctor.stdout);
  assert.equal(parseAgent(doctor).ok, true);
  const init = runWithBlocker([
    "--agent",
    JSON.stringify({ command: "init", args: { db: dbPath } }),
  ]);
  assert.equal(init.code, 0, init.stderr + init.stdout);
  assert.equal(parseAgent(init).ok, true);
  const status = runWithBlocker([
    "--agent",
    JSON.stringify({ command: "db.status", args: { db: dbPath } }),
  ]);
  assert.equal(status.code, 0, status.stderr + status.stdout);
  assert.equal(parseAgent(status).ok, true);

  // Prove the blocker itself fires when an opt-in module IS imported.
  const blocked = spawnSync(
    process.execPath,
    ["--import", registerHooks, "--input-type=module", "-e", 'await import("@shing.wong/sure-state")'],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.notEqual(blocked.status, 0);
  assert.match(`${blocked.stderr}${blocked.stdout}`, /E_LAZY_IMPORT_FORBIDDEN/);
});

test("bundled SKILL.md stays in sync with the CLI catalog", () => {
  const skill = readFileSync(join(pkg, "SKILL.md"), "utf8");
  assert.match(skill, /SPDX-License-Identifier: MIT/);
  assert.match(skill, /^---\n(?:# .*\n)?name: sure-accounting\ndescription: /);
  for (const command of Object.keys(COMMAND_SCHEMA)) {
    assert.ok(
      skill.includes(command) || skill.includes(command.replace(".", " ")),
      `SKILL.md missing ${command}`,
    );
  }
});
