// SPDX-License-Identifier: MIT
// Tests for *_FILE and systemd CREDENTIALS_DIRECTORY secret resolution.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSecretEnv } from "../dist/index.js";

test("readSecretEnv resolves *_FILE, CREDENTIALS_DIRECTORY, precedence, and fails closed on loose perms", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sa-secret-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const explicitFile = join(dir, "mfa-key");
  writeFileSync(explicitFile, "a".repeat(64) + "\n", { mode: 0o600 });
  chmodSync(explicitFile, 0o600);

  const credDir = join(dir, "creds");
  const credDirFile = join(credDir, "SURE_ACCOUNTING_MFA_KEY");
  const looseFile = join(dir, "loose-key");
  writeFileSync(looseFile, "b".repeat(64) + "\n", { mode: 0o644 });
  chmodSync(looseFile, 0o644);

  // Explicit *_FILE wins over CREDENTIALS_DIRECTORY and raw env
  const fromFile = readSecretEnv("SURE_ACCOUNTING_MFA_KEY", {
    SURE_ACCOUNTING_MFA_KEY_FILE: explicitFile,
    CREDENTIALS_DIRECTORY: credDir,
    SURE_ACCOUNTING_MFA_KEY: "c".repeat(64),
  });
  assert.equal(fromFile, "a".repeat(64));

  // CREDENTIALS_DIRECTORY/<NAME> wins over raw env (systemd LoadCredential=)
  const credDir2 = mkdtempSync(join(tmpdir(), "sa-creds-"));
  t.after(() => rmSync(credDir2, { recursive: true, force: true }));
  const credFile2 = join(credDir2, "SURE_ACCOUNTING_MFA_KEY");
  writeFileSync(credFile2, "d".repeat(64) + "\r\n", { mode: 0o400 });
  chmodSync(credFile2, 0o400);
  const fromCreds = readSecretEnv("SURE_ACCOUNTING_MFA_KEY", {
    CREDENTIALS_DIRECTORY: credDir2,
    SURE_ACCOUNTING_MFA_KEY: "c".repeat(64),
  });
  assert.equal(fromCreds, "d".repeat(64));

  // Fallback to raw env when neither *_FILE nor CREDENTIALS_DIRECTORY provides the secret
  const fromRaw = readSecretEnv("SURE_ACCOUNTING_MFA_KEY", {
    CREDENTIALS_DIRECTORY: credDir,
    SURE_ACCOUNTING_MFA_KEY: "e".repeat(64),
  });
  assert.equal(fromRaw, "e".repeat(64));

  // Loose 0644 file fails closed on POSIX
  if (process.platform !== "win32") {
    assert.throws(
      () =>
        readSecretEnv("SURE_ACCOUNTING_MFA_KEY", {
          SURE_ACCOUNTING_MFA_KEY_FILE: looseFile,
        }),
      (err) => err?.code === "E_CLI_ARGS" && /permissions are too open/i.test(err.message),
    );
  }

  // Missing *_FILE fails closed
  assert.throws(
    () =>
      readSecretEnv("SURE_ACCOUNTING_MFA_KEY", {
        SURE_ACCOUNTING_MFA_KEY_FILE: join(dir, "does-not-exist"),
      }),
    (err) => err?.code === "E_CLI_ARGS",
  );
  void credDirFile;
});
