// SPDX-License-Identifier: MIT
// Phase 5 review remediation CLI regressions: auth-active MFA/RBAC checks,
// --agent/argv secret blocklist coverage, offline key path enforcement,
// catalog flag cleanup and offline keygen flow.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  const dir = mkdtempSync(join(tmpdir(), "sure-accounting-p5-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function password() {
  return `C-${randomBytes(6).toString("hex")}A1`;
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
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

test("REV-ACC-5-008/014/017: CLI auth MFA/RBAC, cross-company backup denial and catalog flags", async (t) => {
  const dir = tempDir(t);
  const db = join(dir, "auth.db");
  const env = { SURE_ACCOUNTING_MFA_KEY: process.env.SURE_ACCOUNTING_MFA_KEY };
  const init = await openDriver({ engine: "sqlite", path: db });
  let ownerToken;
  let bookkeeperToken;
  let pendingMfaToken;
  try {
    await initCoreBook(init, {
      modules: ["auth", "multi-company", "worm"],
      companyId: "company-a",
      legalName: "Company A",
      wormEnabled: true,
      wormMode: "outbox",
    });
    await initCoreBook(init, {
      modules: ["multi-company"],
      companyId: "company-b",
      legalName: "Company B",
    });
    const auth = await createAccountingAuth({ driver: init });
    const ownerPw = password();
    const bookPw = password();
    const owner = await auth.register("owner-cli@example.test", ownerPw);
    const book = await auth.register("book-cli@example.test", bookPw);
    await auth.assignRole({ companyId: "company-a", userId: owner.identity.id, role: "company_owner" });
    await auth.assignRole({ companyId: "company-a", userId: book.identity.id, role: "bookkeeper" });
    bookkeeperToken = (await auth.login("book-cli@example.test", bookPw)).token;
    await auth.assignRole({ companyId: "company-b", userId: owner.identity.id, role: "bookkeeper" });
    // Enable MFA; a login without a code yields an mfaVerified=false session.
    const enroll = await auth.enrollMfa(owner.token);
    const code = generateTotp(enroll.secret, { time: Date.now() });
    await auth.confirmMfa(owner.token, code);
    pendingMfaToken = (await auth.login("owner-cli@example.test", ownerPw)).token;
    ownerToken = (await auth.login("owner-cli@example.test", ownerPw, { code: generateTotp(enroll.secret, { time: Date.now() + 30_000 }) })).token;
  } finally {
    await init.close();
  }

  const baseArgs = { db };
  // Unauthenticated -> exit 3, E_AUTH_UNAUTHENTICATED.
  const noToken = agent({ command: "worm.status", args: baseArgs }, { env, dataDir: dir });
  assert.equal(noToken.result.code, 3);
  assert.equal(noToken.body.code, "E_AUTH_UNAUTHENTICATED");

  // Pre-MFA session is rejected with E_MFA_REQUIRED (exit 3) even for a
  // privileged owner on a read-only worm.status verb.
  const preMfa = agent(
    { command: "worm.status", args: baseArgs },
    { env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: pendingMfaToken }, dataDir: dir },
  );
  assert.equal(preMfa.result.code, 3, preMfa.result.stdout);
  assert.equal(preMfa.body.code, "E_MFA_REQUIRED");

  // Bookkeeper lacks backup:run.
  const bookDenied = agent(
    { command: "worm.backup", args: { ...baseArgs, mode: "full" } },
    { env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: bookkeeperToken }, dataDir: dir },
  );
  assert.equal(bookDenied.result.code, 3, bookDenied.result.stdout);
  assert.equal(bookDenied.body.code, "E_AUTH_DENIED");

  // Multi-company company_owner cannot run global backup; requires system_admin.
  const crossTenant = agent(
    { command: "worm.backup", args: { ...baseArgs, mode: "full" } },
    { env: { ...env, SURE_ACCOUNTING_SESSION_TOKEN: ownerToken }, dataDir: dir },
  );
  assert.equal(crossTenant.result.code, 3, crossTenant.result.stdout);
  assert.equal(crossTenant.body.code, "E_AUTH_DENIED");
  assert.match(crossTenant.body.error, /system_admin/i);

  // Catalog cleanup: no dead secret-key-path, no actor/role on worm.sync, and
  // closing-account-id is exposed on period.year-end-close.
  const schema = agent({ command: "help.schema" }, { env, dataDir: dir });
  assert.equal(schema.result.code, 0);
  const commands = schema.body.data.commands;
  assert.ok(commands["worm.keygen-backup"].flags.includes("out-dir"));
  assert.ok(commands["period.year-end-close"].flags.includes("closing-account-id"));
  assert.equal(commands["worm.sync"].flags.includes("actor"), false);
  assert.equal(commands["worm.sync"].flags.includes("role"), false);
  const deadFlag = agent({ command: "worm.status", args: { ...baseArgs, "secret-key-path": "/tmp/x" } }, { env, dataDir: dir });
  assert.equal(deadFlag.result.code, 2);
  assert.equal(deadFlag.body.code, "E_CLI_ARGS");
});

test("REV-ACC-5-014: CLI secret field blocklist and inline backup key rejection", async (t) => {
  const dir = tempDir(t);
  for (const [flag, value] of [
    ["--secret-access-key", "secret"],
    ["--aws-secret-access-key", "secret"],
    ["--private-key", "secret"],
    ["--signing-key", "secret"],
    ["--signing-secret-key", "secret"],
    ["--signing-private-key", "secret"],
    ["--backup-private-key", "secret"],
  ]) {
    const result = run([flag, value], { dataDir: dir });
    assert.notEqual(result.code, 0, flag);
    assert.match(`${result.stdout}${result.stderr}`, /secret field|E_CLI_AGENT/, flag);
  }
  for (const field of [
    "secretAccessKey",
    "awsSecretAccessKey",
    "privateKey",
    "signingKey",
    "signingSecretKey",
    "signingPrivateKey",
    "backupPrivateKey",
  ]) {
    const result = run(["--agent", JSON.stringify({ command: "doctor", args: { [field]: "x" } })], { dataDir: dir });
    assert.equal(result.code, 2, field);
    assert.match(result.stdout, /E_CLI_AGENT/, field);
  }
  const inlineJson = JSON.stringify({ x25519: { keyId: "k", secretKey: "s" }, mlKem768: { keyId: "m", seed: "x" } });
  const inline = run(["worm", "restore", "m", "--backup-secret-key", inlineJson], { dataDir: dir });
  assert.equal(inline.code, 2);
  assert.match(`${inline.stdout}${inline.stderr}`, /E_CLI_AGENT|inline JSON|offline file path/);
  const pem = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ") + "\nMIIB\n" + ["-----END", "PRIVATE", "KEY-----"].join(" ");
  const inlinePem = run(["worm", "restore", "m", "--backup-secret-key", pem], { dataDir: dir });
  assert.equal(inlinePem.code, 2);
  assert.match(`${inlinePem.stdout}${inlinePem.stderr}`, /E_CLI_AGENT|inline JSON|offline file path/);
  const envelopeInline = run(
    ["--agent", JSON.stringify({ command: "worm.restore", args: { manifestId: "m", "backup-secret-key": inlineJson } })],
    { dataDir: dir },
  );
  assert.equal(envelopeInline.code, 2);
  assert.match(envelopeInline.stdout, /E_CLI_AGENT/);
  // Stdin envelope is also rejected (inline key material is never accepted).
  const stdinInline = spawnSync(process.execPath, [bin, "--agent", "-"], {
    encoding: "utf8",
    cwd: root,
    input: JSON.stringify({ command: "worm.restore", args: { manifestId: "m", "backup-secret-key": inlineJson } }),
    env: { ...process.env, SURE_ACCOUNTING_DATA_DIR: dir },
    timeout: 60_000,
  });
  assert.equal(stdinInline.status, 2);
  assert.match(stdinInline.stdout, /E_CLI_AGENT/);
});

test("REV-ACC-5-002: CLI worm keygen-backup writes offline 0600 keys and refuses live key dir", async (t) => {
  const dir = tempDir(t);
  const offline = join(dir, "offline");
  const live = join(dir, "live-keys");
  const ok = agent(
    { command: "worm.keygen-backup", args: { "out-dir": offline } },
    { dataDir: dir, env: { SURE_ACCOUNTING_WORM_KEY_DIR: live } },
  );
  assert.equal(ok.result.code, 0, ok.result.stdout);
  assert.equal(ok.body.ok, true);
  const pubPath = join(offline, "backup-public-key.json");
  const secPath = join(offline, "backup-secret-key.json");
  assert.ok(existsSync(pubPath));
  assert.ok(existsSync(secPath));
  assert.equal(statSync(secPath).mode & 0o777, 0o600);
  const pub = JSON.parse(readFileSync(pubPath, "utf8"));
  const sec = JSON.parse(readFileSync(secPath, "utf8"));
  assert.ok(pub.x25519.publicKey && pub.mlKem768.publicKey);
  assert.ok(sec.x25519.secretKey && sec.mlKem768.seed);

  const overwrite = agent(
    { command: "worm.keygen-backup", args: { "out-dir": offline } },
    { dataDir: dir, env: { SURE_ACCOUNTING_WORM_KEY_DIR: live } },
  );
  assert.equal(overwrite.result.code, 2);
  assert.equal(overwrite.body.code, "E_CLI_ARGS");
  const liveDir = agent(
    { command: "worm.keygen-backup", args: { "out-dir": live } },
    { dataDir: dir, env: { SURE_ACCOUNTING_WORM_KEY_DIR: live } },
  );
  assert.equal(liveDir.result.code, 2);
  assert.match(liveDir.body.error, /offline directory outside the live WORM key directory/i);
});
