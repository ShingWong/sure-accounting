// SPDX-License-Identifier: MIT
// Machine-readable command catalog exposed by help.schema and checked against
// the bundled SKILL.md so the agent documentation cannot drift.

export const CLI_VERSION = "0.1.0-alpha.0";
export const PACKAGE_NAME = "@shing.wong/sure-accounting-cli";

export interface CommandInfo {
  summary: string;
  flags: readonly string[];
  defaults?: Record<string, string | boolean>;
}

export const COMMAND_SCHEMA: Record<string, CommandInfo> = {
  doctor: {
    summary:
      "Check Node version, core.wasm ABI/zero-I/O, sure-store contract, engine availability and (optional) database schema health.",
    flags: ["data-dir", "db", "engine"],
  },
  init: {
    summary:
      "Initialise a book. Default is the minimal 7-table Core GL SQLite profile with no multi-company, WORM, backup, MFA/RBAC or AI ceremony.",
    flags: [
      "data-dir",
      "db",
      "engine",
      "book-name",
      "base-currency",
      "legal-name",
      "profile",
      "modules",
      "multi-company",
      "auth",
      "worm",
      "advanced-gl",
      "ai",
    ],
    defaults: { engine: "sqlite", profile: "simple" },
  },
  "db.migrate": {
    summary: "Apply the selected schema modules idempotently to an existing database.",
    flags: [
      "data-dir",
      "db",
      "engine",
      "profile",
      "modules",
      "multi-company",
      "auth",
      "worm",
      "advanced-gl",
      "ai",
    ],
    defaults: { engine: "sqlite", profile: "simple" },
  },
  "db.status": {
    summary: "Report database engine, schema version and expected tables for the selected modules.",
    flags: ["data-dir", "db", "engine", "profile", "modules"],
  },
  "help.schema": {
    summary: "Return this machine-readable command catalog and --agent envelope contract.",
    flags: [],
  },
};

export const AGENT_ENVELOPE = {
  forms: [
    "--agent '<json>'",
    "--agent -",
    "--agent-stdin",
  ],
  request: {
    command: "string (required)",
    args: "object (optional; keys are flags in kebab-case or camelCase)",
  },
  success: "{ ok: true, command, data, meta: { version } }",
  error: "{ ok: false, command, code, error, details, exitCode, meta: { version } }",
  secretFieldsRejectedInArgv: [
    "password",
    "passphrase",
    "token",
    "secretKey",
    "totpSecret",
    "apiKey",
  ],
  notes: [
    "No interactive prompts; stdout is exactly one JSON object.",
    "Secrets must never travel in argv; pipe the envelope on stdin and use env vars where supported.",
    "Non-zero exit code on error.",
  ],
} as const;

export const EXIT_CODES = {
  0: "success",
  1: "domain, accounting, storage, or runtime error",
  2: "CLI usage, flag, or --agent JSON envelope error",
  3: "authentication, MFA, or authorization/RBAC denial",
  4: "concurrency conflict (409) or active resource lock held by another actor",
} as const;
