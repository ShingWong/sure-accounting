// SPDX-License-Identifier: MIT
// Resolve sensitive configuration from *_FILE or systemd CREDENTIALS_DIRECTORY
// before falling back to raw environment variables, so production secrets do
// not need to reside in /proc/<pid>/environ.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { AccountingError } from "./errors.js";

function readRestrictedFile(
  filePath: string,
  label: string,
  allowGroupRead: boolean,
): string {
  const resolved = resolve(filePath);
  let stats;
  try {
    stats = statSync(resolved);
  } catch (error) {
    throw new AccountingError(
      "E_CLI_ARGS",
      `${label} secret file could not be read`,
      undefined,
      { cause: error },
    );
  }
  if (!stats.isFile()) {
    throw new AccountingError("E_CLI_ARGS", `${label} secret path must be a regular file`);
  }
  if (process.platform !== "win32") {
    const forbiddenMask = allowGroupRead ? 0o007 : 0o077;
    if ((stats.mode & forbiddenMask) !== 0) {
      throw new AccountingError(
        "E_CLI_ARGS",
        `${label} secret file permissions are too open (require ${allowGroupRead ? "no world access" : "0600 or 0400"})`,
      );
    }
  }
  return readFileSync(resolved, "utf8").trim();
}

/**
 * Resolve a secret value using the following precedence:
 * 1. `<NAME>_FILE` — explicit file path (must be owner-only 0600/0400 on POSIX).
 * 2. `${CREDENTIALS_DIRECTORY}/<NAME>` — systemd LoadCredential= / SetCredentialEncrypted=.
 * 3. `<NAME>` — raw environment variable fallback.
 */
export function readSecretEnv(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const fileVar = `${name}_FILE`;
  const explicitPath = env[fileVar];
  if (typeof explicitPath === "string" && explicitPath.trim().length > 0) {
    return readRestrictedFile(explicitPath.trim(), fileVar, false);
  }
  const credDir = env.CREDENTIALS_DIRECTORY;
  if (
    typeof credDir === "string" &&
    credDir.trim().length > 0 &&
    /^[A-Za-z0-9_.-]+$/.test(name)
  ) {
    const candidate = join(credDir.trim(), name);
    if (existsSync(candidate)) {
      return readRestrictedFile(candidate, `CREDENTIALS_DIRECTORY/${name}`, true);
    }
  }
  const raw = env[name];
  return typeof raw === "string" ? raw : undefined;
}
