// SPDX-License-Identifier: MIT
// Dual human + --agent JSON envelope CLI. Default boot imports only Node
// built-ins and the tiny catalog; host-node/core/sure-store and GL/GnuCash
// modules are loaded lazily per command so headless --agent cold start stays
// well under 150 ms.

import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_ENVELOPE,
  CLI_VERSION,
  COMMAND_SCHEMA,
  EXIT_CODES,
  PACKAGE_NAME,
} from "./catalog.js";
import {
  CliError,
  dataDir,
  dbTarget,
  flagBool,
  flagString,
  isRecord,
  toKebab,
  type CliErrorLike,
  type Context,
  type Flags,
} from "./framework.js";
import { planOnlyEnvelope, preflightEnvelope, readNoopEnvelope } from "./dry-run.js";

export { AGENT_ENVELOPE, CLI_VERSION, COMMAND_SCHEMA, EXIT_CODES, PACKAGE_NAME };
export type { CommandInfo } from "./catalog.js";
export type { CliErrorLike } from "./framework.js";

function canonicalSecretKey(key: string): string {
  return key.replace(/[-_]/g, "").toLowerCase();
}

const SECRET_FIELDS = new Set(
  [
    "password",
    "passphrase",
    "token",
    "sessionToken",
    "secretKey",
    "totpSecret",
    "apiKey",
    "secretAccessKey",
    "awsSecretAccessKey",
    "privateKey",
    "signingKey",
    "signingSecretKey",
    "signingPrivateKey",
    "backupPrivateKey",
  ].map(canonicalSecretKey),
);

export const VALUE_FLAGS = new Set([
  "data-dir",
  "db",
  "engine",
  "book-name",
  "base-currency",
  "legal-name",
  "profile",
  "modules",
  "book-id",
  "company-id",
  "template",
  "code",
  "name",
  "type",
  "parent",
  "description",
  "normal-balance",
  "currency",
  "commodity",
  "scu",
  "id",
  "number",
  "account",
  "date",
  "post-date",
  "num",
  "idempotency-key",
  "invoice-id",
  "created-by",
  "approved-by",
  "posted-by",
  "role",
  "actor",
  "status",
  "from",
  "to",
  "limit",
  "reconcile",
  "statuses",
  "as-of",
  "start",
  "end",
  "mode",
  "period",
  "file",
  "format",
  "source-id",
  "expected-plan-hash",
  "encoding",
  "host",
  "port",
  "ui-dir",
  "expected-version",
  "splits",
  "attachments",
  "tx-guid",
  "manifest-id",
  "backup-secret-key",
  "out-dir",
  "verify-key",
  "granularity",
  "epoch",
  "retention-days",
  "chunk-size",
  "backup-id",
  "lock-mode",
  "closing-account",
  "closing-account-id",
  "out",
  "from-date",
  "to-date",
  "basis",
  "comparative-as-of",
  "comparative-from",
  "comparative-to",
  "fiscal-year-start",
  "generated-at",
  "accounts",
  "title",
  "email",
  "phone",
  "address",
  "billing-address",
  "terms-days",
  "tax-id",
  "default-expense-account",
  "doc-type",
  "contact-type",
  "contact-id",
  "customer-id",
  "vendor-id",
  "issue-date",
  "due-date",
  "memo",
  "lines",
  "amount",
  "quantity",
  "unit-price",
  "tax-amount",
  "tax-code",
  "cost-center",
  "job",
  "account-id",
  "payment-date",
  "method",
  "reference",
  "bank-account",
  "batch-date",
  "items",
  "invoice-ids",
  "budget-id",
  "fiscal-year",
  "year",
  "statement-id",
  "statement",
  "filename",
  "content",
  "line-id",
  "split-id",
  "tx-id",
  "session-id",
  "priority",
  "pattern",
  "match-field",
  "rule-id",
  "from-currency",
  "to-currency",
  "base-currency",
  "rate",
  "settlement-date",
  "settlement-rate",
  "issue-rate",
  "frequency",
  "interval-count",
  "start-date",
  "end-date",
  "day-of-month",
  "template",
  "scheduled-id",
  "proposal-id",
  "question",
  "attachment-id",
  "mail-file",
  "subject",
  "body",
  "source",
  "started-by",
  "closed-by",
  "reviewed-by",
  "ar-account",
  "ap-account",
  "tax-account",
  "q",
  "cursor",
  "slug",
  "display-name",
  "fiscal-year-start-month",
  "color",
  "website",
  "footer",
  "terms",
  "payment-instructions",
  "alt",
  "max-height",
  "assign",
  "invoice-prefix",
  "invoice-number-pattern",
  "batch-id",
]);

export const BOOL_FLAGS = new Set([
  "subledgers",
  "is-1099",
  "only-1099",
  "base64",
  "post",
  "mfa-verified",
  "approved",
  "replayed",
  "multi-company",
  "auth",
  "worm",
  "advanced-gl",
  "ai",
  "help",
  "version",
  "agent-stdin",
  "include-archived",
  "placeholder",
  "hidden",
  "non-std-scu",
  "reopen",
  "include-zero",
  "include-pending",
  "include-payment-link",
  "dry-run",
  "include-non-posted",
  "no-open",
  "allow-remote",
  "secure-cookies",
  "trust-proxy",
  "replay",
  "s3-only",
  "full",
  "check-retention",
  "check-last-modified",
  "force",
  "comparative",
  "yes",
  "monochrome",
]);

const COMMAND_ALIASES: Record<string, string> = {
  schema: "help.schema",
  coa: "coa.list",
  "coa.catalog": "coa.list",
  "coa.seed": "coa.apply",
  account: "account.list",
  "account.create": "account.add",
  journal: "journal.list",
  period: "period.list",
  "period.soft.close": "period.soft-close",
  "period.hard.close": "period.hard-close",
  "period.softclose": "period.soft-close",
  "period.hardclose": "period.hard-close",
  "period.yearendclose": "period.year-end-close",
  "period.yearend-close": "period.year-end-close",
  "trial.balance": "trial-balance",
  trial_balance: "trial-balance",
  trialbalance: "trial-balance",
  customer: "customer.list",
  vendor: "vendor.list",
  invoice: "invoice.list",
  bill: "bill.list",
  payment: "payment.apply",
  bank: "bank.statement.list",
  fx: "fx.rate.get",
  budget: "budget.list",
  dimension: "dimension.cost-center.list",
  scheduled: "scheduled.list",
  ai: "ai.proposals",
};

const USAGE = `sure-accounting ${CLI_VERSION} — double-entry accounting with a zero-I/O WASM core

usage: sure-accounting <command> [options]

commands:
  doctor                         check Node, core.wasm ABI/zero-I/O, sure-store
                                 contract, engines and optional DB schema
  init                           initialise the default minimal 7-table Core GL
                                 SQLite profile (advanced modules are opt-in)
  db migrate                     apply selected schema modules to a database
  db status                      report engine, schema version and tables
  coa list                       list sample MIT COA templates
  coa apply <template>           apply a COA template to the active book
  account add|list|tree|update|archive
                                 chart of accounts management
  journal draft|approve|post|reverse|void|list|get
                                 balanced journal lifecycle
  register <account>             account register with running balance
  trial-balance                  exact trial balance (debits == credits)
  report <type>                  print-ready sure-document report (trial-balance,
                                 gl-detail, income-statement, balance-sheet,
                                 cash-flow, journal-register, worm-certificate,
                                 ar-aging, ap-aging, vendor-tax, budget-variance)
  customer|vendor|invoice|bill|payment|payment-batch|bank|fx|budget|dimension|
  scheduled|ai <verb>            extended subledgers, reconciliation, FX,
                                 budgets, schedules and optional AI workflows
  period list|open|close|soft-close|hard-close|year-end-close
                                 accounting period lifecycle
  worm status|sync|verify|export-proof|backup|restore|keygen-backup
                                 S3 WORM chain, hybrid PQC proofs & epoch backups
  gnucash import|export          clean-room GnuCash XML/SQLite bridge (lazy)
  quickbooks import|export       clean-room QuickBooks IIF/CSV/ZIP bridge (lazy)
  serve                          start the server-hosted Web UI + WebSocket (HTTP/WS)
  help.schema                    print the machine-readable command catalog
  --version                      print the version
  --help                         print this help

Common flags:
  --data-dir <path>              data directory (default: ./data or
                                 SURE_ACCOUNTING_DATA_DIR)
  --db <path>                    explicit SQLite/Turso database file
  --engine <sqlite|turso|postgres>
                                 database engine (default: sqlite)
  --book-id <id> --company-id <id>
                                 select an explicit book/company scope
  --profile <simple|all>         schema profile (default: simple = 7 core tables)
  --modules a,b,c                opt-in modules: multi-company, auth, worm,
                                 advanced-gl, ai, subledgers (core is always included)
  --multi-company --auth --worm --advanced-gl --ai --subledgers
                                 shorthand module toggles
  --book-name <name>             default book name on init
  --base-currency <ISO4217>      base currency on init (default: USD)
  --legal-name <name>            legal company name when multi-company enabled
  --file <path> --format <xml|sqlite|auto>
                                 GnuCash bridge file and format
  --splits '<json>'              exact rational journal split lines
  --host <addr> --port <n>       Web server bind (default 127.0.0.1:0 loopback)
  --ui-dir <path>                built UI assets directory (default ui/dist)
  --no-open                      do not open a browser
  --allow-remote                 permit a non-loopback bind (requires auth)
  --secure-cookies               force Secure cookies (default on --allow-remote/TLS proxy)
  --trust-proxy                  trust X-Forwarded-Proto/Host only behind a configured proxy

--agent envelope forms (stdout is exactly one JSON object; no prompts):
  sure-accounting --agent '{"command":"doctor"}'
  sure-accounting --agent '{"command":"init","args":{"data-dir":"./data"}}'
  echo '{"command":"journal.list"}' | sure-accounting --agent -
  sure-accounting --agent-stdin < envelope.json

Secrets (password, passphrase, token, secretKey, totpSecret, apiKey) must not
travel in argv; use stdin/env instead. Exit codes: 0 ok, 1 domain/runtime,
2 CLI/envelope, 3 auth/MFA/RBAC, 4 conflict/lock.
`;

function checkSecretFlag(name: string): void {
  const normalized = name.replace(/^--/, "");
  if (hasSecretKey(normalized)) {
    throw new CliError(
      "E_CLI_AGENT",
      `secret field "${normalized}" must not travel in argv; use stdin or environment variables`,
      2,
    );
  }
}

function scanJsonStringSecrets(value: string, path: string): void {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  assertNoArgvSecrets(parsed, path, false);
}

function assertOfflineKeyPathFlag(name: string, value: string): void {
  if (name !== "backup-secret-key") return;
  const trimmed = value.trim();
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith("-----BEGIN") ||
    trimmed.includes("\n") ||
    trimmed.includes("\r") ||
    /"x25519"|"mlKem768"|"secretKey"|"seed"/.test(trimmed)
  ) {
    throw new CliError(
      "E_CLI_AGENT",
      "--backup-secret-key accepts only an offline file path; inline JSON/PEM key material is rejected",
      2,
    );
  }
}

function parseArgs(argv: string[]): Flags {
  const positional: string[] = [];
  const values = new Map<string, string | boolean>();
  const structured = new Map<string, unknown>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      if (arg.startsWith("-") && arg.length > 0) {
        throw new CliError("E_CLI_ARGS", `unknown option '${arg}'`, 2);
      }
      positional.push(arg);
      continue;
    }
    const rawName = arg.slice(2);
    const eq = rawName.indexOf("=");
    const name = eq === -1 ? rawName : rawName.slice(0, eq);
    const inline = eq === -1 ? undefined : rawName.slice(eq + 1);
    checkSecretFlag(name);
    if (BOOL_FLAGS.has(name)) {
      if (inline === undefined || inline === "true") {
        values.set(name, true);
        continue;
      }
      if (inline === "false") {
        values.set(name, false);
        continue;
      }
      throw new CliError("E_CLI_ARGS", `--${name} must be true or false`, 2);
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new CliError("E_CLI_ARGS", `unknown option '${arg}'`, 2);
    }
    if (inline !== undefined) {
      scanJsonStringSecrets(inline, `--${name}`);
      assertOfflineKeyPathFlag(name, inline);
      values.set(name, inline);
      continue;
    }
    const value = argv[index + 1];
    if (
      value === undefined ||
      (value.startsWith("--") && !(name === "backup-secret-key" && value.startsWith("-----BEGIN")))
    ) {
      throw new CliError("E_CLI_ARGS", `${arg} needs a value`, 2);
    }
    scanJsonStringSecrets(value, `--${name}`);
    assertOfflineKeyPathFlag(name, value);
    values.set(name, value);
    index += 1;
  }
  return { positional, values, structured };
}

function aliasFor(command: string): string {
  return COMMAND_ALIASES[command] ?? command;
}

function resolveCommand(argv: string[]): { name: string; rest: string[] } | null {
  const [first, second, third, ...tail] = argv;
  if (first === undefined) return null;
  if (third !== undefined) {
    const threeKey = `${first}.${second}.${third}`;
    const threeName = aliasFor(threeKey);
    if (Object.prototype.hasOwnProperty.call(COMMAND_SCHEMA, threeName)) {
      return { name: threeName, rest: tail };
    }
  }
  if (second !== undefined) {
    const twoKey = `${first}.${second}`;
    const twoName = aliasFor(twoKey);
    if (Object.prototype.hasOwnProperty.call(COMMAND_SCHEMA, twoName)) {
      return { name: twoName, rest: [third, ...tail].filter((item): item is string => item !== undefined) };
    }
  }
  const oneName = aliasFor(first);
  if (!Object.prototype.hasOwnProperty.call(COMMAND_SCHEMA, oneName)) return null;
  return { name: oneName, rest: argv.slice(1) };
}

function normalizeAgentArgs(args: unknown, allowedFlags: ReadonlySet<string>): Flags {
  const values = new Map<string, string | boolean>();
  const structured = new Map<string, unknown>();
  const positional: string[] = [];
  if (!isRecord(args)) {
    throw new CliError("E_CLI_AGENT", "--agent args must be a JSON object", 2);
  }
  for (const [rawKey, rawValue] of Object.entries(args)) {
    if (rawKey === "positional" || rawKey === "_") {
      if (!Array.isArray(rawValue)) {
        throw new CliError("E_CLI_AGENT", `args.${rawKey} must be an array of positionals`, 2);
      }
      for (const item of rawValue) {
        if (typeof item === "string" || typeof item === "number" || typeof item === "bigint") {
          positional.push(String(item));
        } else {
          throw new CliError("E_CLI_AGENT", `args.${rawKey} must contain only scalar values`, 2);
        }
      }
      continue;
    }
    const name = toKebab(rawKey);
    if (hasSecretKey(rawKey)) {
      // Secrets are only allowed on stdin; argv scanning already rejected them.
      // No command consumes secret args directly, so do not expose them as flags.
      continue;
    }
    if (!allowedFlags.has(name)) {
      throw new CliError("E_CLI_ARGS", `unknown argument '${rawKey}'`, 2);
    }
    if (rawValue === undefined || rawValue === null) continue;
    if (BOOL_FLAGS.has(name)) {
      if (typeof rawValue !== "boolean") {
        throw new CliError("E_CLI_ARGS", `argument '${rawKey}' must be a boolean`, 2);
      }
      values.set(name, rawValue);
      continue;
    }
    if (rawValue === false) continue;
    if (rawValue === true) {
      throw new CliError("E_CLI_ARGS", `argument '${rawKey}' requires a value`, 2);
    }
    if (Array.isArray(rawValue)) {
      if (rawValue.some((item) => typeof item === "object" && item !== null)) {
        structured.set(name, rawValue);
      } else {
        values.set(name, rawValue.map((item) => String(item)).join(","));
      }
      continue;
    }
    if (isRecord(rawValue)) {
      structured.set(name, rawValue);
      continue;
    }
    if (typeof rawValue === "string" || typeof rawValue === "number" || typeof rawValue === "bigint") {
      assertOfflineKeyPathFlag(name, String(rawValue));
      values.set(name, String(rawValue));
      continue;
    }
    throw new CliError("E_CLI_AGENT", `args.${rawKey} must be a string, number, boolean, array or object`, 2);
  }
  return { positional, values, structured };
}

const ONE_POSITIONAL_COMMANDS = new Set([
  "coa.apply",
  "register",
  "period.close",
  "period.soft-close",
  "period.hard-close",
  "period.year-end-close",
  "worm.export-proof",
  "worm.backup",
  "worm.keygen-backup",
  "worm.restore",
  "report",
]);

function assertPositionals(command: string, flags: Flags): void {
  const max = ONE_POSITIONAL_COMMANDS.has(command) ? 1 : 0;
  if (flags.positional.length > max) {
    throw new CliError(
      "E_CLI_ARGS",
      max === 0
        ? `${command} does not accept positional arguments`
        : `${command} accepts at most one positional argument`,
      2,
    );
  }
}

function assertFlagsAllowed(command: string, flags: Flags): void {
  const allowed = new Set(COMMAND_SCHEMA[command]?.flags ?? []);
  for (const key of flags.values.keys()) {
    if (key === "help" || key === "version") continue;
    if (!allowed.has(key)) {
      throw new CliError("E_CLI_ARGS", `option "--${key}" is not supported by ${command}`, 2);
    }
  }
  for (const key of flags.structured.keys()) {
    if (!allowed.has(key)) {
      throw new CliError("E_CLI_ARGS", `option "--${key}" is not supported by ${command}`, 2);
    }
  }
  assertPositionals(command, flags);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk as string, "utf8"));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim().length === 0) {
    throw new CliError("E_CLI_AGENT", "--agent needs a JSON envelope on stdin", 2);
  }
  return text;
}

function hasSecretKey(key: string): boolean {
  if (key === "backup-secret-key" || key === "backupSecretKey") return false;
  const canonical = canonicalSecretKey(key);
  if (SECRET_FIELDS.has(canonical)) return true;
  const suffixes = [
    "password",
    "passphrase",
    "secret",
    "secretkey",
    "token",
    "apikey",
    "accesskey",
    "privatekey",
    "credential",
  ];
  return suffixes.some((suffix) => canonical.endsWith(suffix));
}

function assertNoArgvSecrets(value: unknown, path: string, fromStdin: boolean): void {
  if (fromStdin) return;
  if (typeof value === "string") {
    scanJsonStringSecrets(value, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoArgvSecrets(item, `${path}[${index}]`, fromStdin));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path ? `${path}.${key}` : key;
    if (hasSecretKey(key)) {
      throw new CliError(
        "E_CLI_AGENT",
        `secret field "${childPath}" must not travel in argv; use --agent - and pipe the envelope on stdin`,
        2,
      );
    }
    assertNoArgvSecrets(child, childPath, fromStdin);
  }
}

function parseAgentEnvelope(
  raw: string,
  fromStdin: boolean,
): { command: string; merged: Record<string, unknown>; secrets: Record<string, unknown> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliError(
      "E_CLI_AGENT",
      `--agent is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      2,
    );
  }
  if (!isRecord(parsed)) {
    throw new CliError("E_CLI_AGENT", "--agent must be a JSON object", 2);
  }
  if (parsed.args !== undefined && !isRecord(parsed.args)) {
    throw new CliError("E_CLI_AGENT", "--agent args must be a JSON object", 2);
  }
  assertNoArgvSecrets(parsed, "", fromStdin);
  const commandRaw = parsed.command;
  if (typeof commandRaw !== "string" || commandRaw.trim().length === 0) {
    throw new CliError("E_CLI_AGENT", '--agent needs a string "command"', 2);
  }
  const command = commandRaw.trim().replace(/\s+/g, ".");
  const argsRecord = isRecord(parsed.args) ? parsed.args : {};
  const topLevel: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "command" || key === "args") continue;
    if (!(key in argsRecord)) topLevel[key] = value;
  }
  const secrets: Record<string, unknown> = {};
  for (const source of [parsed, argsRecord]) {
    for (const [key, value] of Object.entries(source)) {
      if (hasSecretKey(key)) secrets[canonicalSecretKey(key)] = value;
    }
  }
  return { command, merged: { ...topLevel, ...argsRecord }, secrets };
}

function jsonStringify(value: unknown, space?: number): string {
  return JSON.stringify(value, (_key, child) => (typeof child === "bigint" ? child.toString() : child), space);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${jsonStringify(value)}\n`);
}

function selectedModules(flags: Flags): { profile?: "simple" | "all"; modules?: string[] } {
  const profileRaw = flagString(flags, "profile");
  let profile: "simple" | "all" | undefined;
  if (profileRaw !== undefined) {
    if (profileRaw !== "simple" && profileRaw !== "all") {
      throw new CliError("E_CLI_ARGS", "--profile must be simple or all", 2);
    }
    profile = profileRaw;
  }
  const modules = new Set<string>();
  const raw = flagString(flags, "modules");
  if (raw) {
    for (const item of raw.split(",")) {
      const name = item.trim();
      if (name.length > 0) modules.add(name);
    }
  }
  if (flagBool(flags, "multi-company")) modules.add("multi-company");
  if (flagBool(flags, "auth")) modules.add("auth");
  if (flagBool(flags, "worm")) modules.add("worm");
  if (flagBool(flags, "advanced-gl")) modules.add("advanced-gl");
  if (flagBool(flags, "ai")) modules.add("ai");
  if (flagBool(flags, "subledgers")) modules.add("subledgers");
  if (modules.size === 0) {
    return profile ? { profile } : {};
  }
  const list = [...modules];
  return profile ? { profile, modules: list } : { modules: list };
}

function versionLine(): string {
  return `sure-accounting ${CLI_VERSION}`;
}

async function commandDoctor(flags: Flags, ctx: Context): Promise<Record<string, unknown>> {
  const major = Number(process.versions.node.split(".")[0]);
  if (!Number.isInteger(major) || major < 22) {
    throw new CliError("E_CLI_FAILED", `Node >= 22 is required (running ${process.version})`, 1);
  }
  const envWasm = ctx.env.SURE_APP_CORE_WASM ?? ctx.env.SURE_ACCOUNTING_CORE_WASM;
  let wasmPath: string;
  if (envWasm && existsSync(envWasm)) {
    wasmPath = envWasm;
  } else if (typeof import.meta.resolve === "function") {
    wasmPath = fileURLToPath(import.meta.resolve("@shing.wong/sure-accounting-core/wasm"));
  } else {
    wasmPath = fileURLToPath(new URL("../../core/dist/core.wasm", import.meta.url));
  }
  if (!existsSync(wasmPath)) {
    throw new CliError("E_WASM_ABI_MISMATCH", `core.wasm not found at ${wasmPath}`, 1);
  }
  const bytes = readFileSync(wasmPath);
  const module = new WebAssembly.Module(new Uint8Array(bytes));
  const imports = WebAssembly.Module.imports(module);
  const zeroIo = imports.length === 0;
  if (!zeroIo) {
    throw new CliError(
      "E_WASM_ABI_MISMATCH",
      `core.wasm imports host functions: ${imports.map((i) => `${i.module}.${i.name}`).join(", ")}`,
      1,
    );
  }
  const instance = new WebAssembly.Instance(module, {});
  const exports = instance.exports as unknown as Record<string, unknown>;
  if (typeof exports.sure_version !== "function") {
    throw new CliError("E_WASM_ABI_MISMATCH", "core.wasm does not export sure_version()", 1);
  }
  const abiVersion = (exports.sure_version as () => number)();
  if (abiVersion !== 1) {
    throw new CliError("E_WASM_ABI_MISMATCH", `expected core ABI 1, got ${String(abiVersion)}`, 1);
  }
  const sureInit = exports.sure_init as (ptr: number, len: number) => number;
  if (sureInit(0, 0) !== 0) throw new CliError("E_WASM_ABI_MISMATCH", "sure_init failed", 1);
  const encoder = new TextEncoder();
  const kindBytes = encoder.encode("ping");
  const dataBytes = encoder.encode("{}");
  const memory = exports.memory as WebAssembly.Memory;
  const alloc = exports.sure_alloc as (len: number) => number;
  const feed = exports.sure_feed as (kp: number, kl: number, dp: number, dl: number) => number;
  const feedPtr = alloc(kindBytes.length + dataBytes.length);
  if (!feedPtr) throw new CliError("E_WASM_ABI_MISMATCH", "sure_alloc failed", 1);
  const region = new Uint8Array(memory.buffer, feedPtr, kindBytes.length + dataBytes.length);
  region.set(kindBytes, 0);
  region.set(dataBytes, kindBytes.length);
  if (feed(feedPtr, kindBytes.length, feedPtr + kindBytes.length, dataBytes.length) !== 0) {
    throw new CliError("E_WASM_ABI_MISMATCH", "sure_feed failed", 1);
  }
  const effectLen = (exports.sure_drain_len as () => number)();
  const effectPtr = (exports.sure_drain as () => number)();
  let ping: unknown = [];
  if (effectLen > 0) {
    ping = JSON.parse(new TextDecoder().decode(new Uint8Array(memory.buffer, effectPtr, effectLen)));
  }
  let contractPath: string;
  if (ctx.env.SURE_STORE_CONTRACTS && existsSync(ctx.env.SURE_STORE_CONTRACTS)) {
    contractPath = ctx.env.SURE_STORE_CONTRACTS;
  } else if (typeof import.meta.resolve === "function") {
    contractPath = fileURLToPath(import.meta.resolve("@shing.wong/sure-store/contracts"));
  } else {
    throw new CliError(
      "E_CLI_FAILED",
      "sure-store contracts path is not configured (set SURE_STORE_CONTRACTS in packaged hosts)",
      1,
    );
  }
  const contract = JSON.parse(readFileSync(contractPath, "utf8")) as { specVersion?: string };
  const spec = contract.specVersion ?? "unknown";

  function canResolve(specifier: string): boolean {
    try {
      import.meta.resolve(specifier);
      return true;
    } catch {
      return false;
    }
  }

  let database: Record<string, unknown> | undefined;
  const explicitDb = flagString(flags, "db");
  const envDb = ctx.env.SURE_ACCOUNTING_DB_PATH;
  const defaultPath = join(dataDir(flags, ctx.env), "accounting.db");
  const engine = (flagString(flags, "engine") ?? ctx.env.SURE_ACCOUNTING_DB_ENGINE ?? "sqlite").toLowerCase();
  const targetPath = explicitDb ? resolve(explicitDb) : envDb ? resolve(envDb) : defaultPath;
  if (engine !== "postgres" && existsSync(targetPath)) {
    const host = await import("@shing.wong/sure-accounting-host-node");
    const driver = await host.openDriver({ engine, path: targetPath, readOnly: engine === "sqlite" });
    try {
      const status = await host.schemaStatus(driver);
      database = {
        engine,
        exists: true,
        schemaVersion: status.schemaVersion,
        expectedVersion: status.expectedVersion,
        tables: status.actualTables,
        expectedTables: status.expectedTables,
        actualTables: status.actualTables,
      };
    } finally {
      await driver.close();
    }
  } else if (engine !== "postgres") {
    database = { engine, exists: false, path: targetPath };
  } else {
    database = { engine, checkSkipped: "pass --db not required; use db status for PostgreSQL" };
  }

  return {
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    core: {
      path: wasmPath,
      bytes: bytes.length,
      abiVersion,
      imports: imports.length,
      zeroIo,
      pingOk: Array.isArray(ping) && isRecord(ping[0]) && ping[0].kind === "pong",
    },
    sureStore: { specVersion: spec },
    engines: {
      sqlite: canResolve("node:sqlite"),
      turso: canResolve("@tursodatabase/database/compat"),
      postgres: canResolve("pg"),
    },
    lazyOptionalModules: [
      "sure-state",
      "sure-worm",
      "sure-mail",
      "sure-gentic",
      "pg",
      "turso",
      "positronic",
      "gnucash-xml",
      "gnucash-sqlite",
      "sure-accounting-reports",
      "sure-accounting-host-node/subledgers",
      "sure-accounting-host-node/ai-workflows",
      "sure-accounting-host-node/bank-import",
      "sure-accounting-host-node/quickbooks",
      "sure-document",
      "sure-factor",
      "sure-ui",
    ],
    database,
    checks: {
      node: true,
      coreZeroIo: zeroIo,
      coreAbi: abiVersion === 1,
      ping: Array.isArray(ping) && isRecord(ping[0]) && ping[0].kind === "pong",
    },
  };
}

async function commandInit(flags: Flags, ctx: Context): Promise<Record<string, unknown>> {
  const target = dbTarget(flags, ctx.env);
  if (target.engine !== "sqlite" && target.engine !== "turso" && target.engine !== "postgres") {
    throw new CliError("E_CLI_ARGS", `unsupported engine "${target.engine}"`, 2);
  }
  const dryRunInit = flagBool(flags, "dry-run");
  if (!dryRunInit && target.path) {
    mkdirSync(dirname(target.path), { recursive: true });
  }
  const moduleSelection = selectedModules(flags);
  const baseCurrency = (flagString(flags, "base-currency") ?? "USD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(baseCurrency)) {
    throw new CliError("E_CLI_ARGS", "--base-currency must be a 3-letter ISO 4217 code", 2);
  }
  const host = await import("@shing.wong/sure-accounting-host-node");
  if (flagBool(flags, "dry-run")) {
    const rendered = host.renderSchema(target.engine as "sqlite" | "turso" | "postgres", moduleSelection);
    const bookNameDry = flagString(flags, "book-name") ?? "Default Book";
    const warnings = rendered.optionalModules.length > 0
      ? [`optional-module table DDL is resolved from the module registry at apply time: ${rendered.optionalModules.join(", ")}`]
      : [];
    return planOnlyEnvelope({
      command: "init",
      planPrecision: "estimated",
      planMechanism: "pure_plan",
      actions: [{ action: "initialise_book_plan", target: target.path ?? target.engine, summary: "plan schema init and seed book without creating files or DB" }],
      plan: {
        engine: target.engine,
        dbPath: target.path ?? null,
        modules: rendered.modules,
        optionalModules: rendered.optionalModules,
        tableCount: rendered.tables.length,
        tables: rendered.tables,
        statements: rendered.statements.length,
        bookName: bookNameDry,
        baseCurrency,
      },
      warnings,
    });
  }
  const bookName = flagString(flags, "book-name");
  const legalName = flagString(flags, "legal-name");
  const requestedModules =
    moduleSelection.modules ??
    (moduleSelection.profile === "all"
      ? ["multi-company", "auth", "worm", "advanced-gl", "ai", "subledgers"]
      : []);
  const wormRequested = requestedModules.includes("worm") || flagBool(flags, "worm");
  const result = await host.initAccountingHost({
    engine: target.engine,
    ...(target.path ? { path: target.path } : {}),
    ...(target.connectionString ? { connectionString: target.connectionString } : {}),
    ...moduleSelection,
    ...(bookName !== undefined ? { bookName } : {}),
    ...(legalName !== undefined ? { legalName } : {}),
    ...(wormRequested ? { wormEnabled: true, wormMode: "outbox" as const } : {}),
    baseCurrency,
  });
  return {
    engine: result.engine,
    ...(target.path ? { dbPath: target.path } : {}),
    schemaVersion: result.schemaVersion,
    modules: result.modules,
    tableCount: result.tables.length,
    tables: result.tables,
    companyId: result.companyId,
    bookId: result.bookId,
    bookName: result.bookName,
    baseCurrency: result.baseCurrencyMnemonic,
    baseCurrencyId: result.baseCurrencyId,
    seeded: result.seeded,
  };
}

async function commandDbMigrate(flags: Flags, ctx: Context): Promise<Record<string, unknown>> {
  const target = dbTarget(flags, ctx.env);
  const moduleSelection = selectedModules(flags);
  const host = await import("@shing.wong/sure-accounting-host-node");
  const engine = target.engine as "sqlite" | "turso" | "postgres";
  if (flagBool(flags, "dry-run")) {
    const isMemory = Boolean(target.path?.startsWith(":"));
    const filePath = target.engine === "postgres" || !target.path || isMemory ? null : target.path;
    const dbExists = filePath ? existsSync(filePath) : target.engine === "postgres";
    if (!dbExists) {
      const rendered = host.renderSchema(engine, moduleSelection);
      const warnings = rendered.optionalModules.length > 0
        ? [`optional-module table DDL is resolved from the module registry at apply time: ${rendered.optionalModules.join(", ")}`]
        : [];
      return planOnlyEnvelope({
        command: "db.migrate",
        planPrecision: "estimated",
        planMechanism: "pure_plan",
        actions: [{
          action: "apply_schema_plan",
          target: target.path ?? target.engine,
          summary: "compute pending schema DDL without opening or creating a database file",
        }],
        plan: {
          engine: target.engine,
          dbExists: false,
          currentSchemaVersion: 0,
          pendingTables: rendered.tables,
          pendingStatements: rendered.statements.length,
          statements: rendered.statements,
          modules: rendered.modules,
          optionalModules: rendered.optionalModules,
        },
        warnings,
      });
    }
    const driver = await host.openDriver({
      engine: target.engine,
      ...(target.path && !isMemory ? { path: target.path } : {}),
      ...(target.connectionString ? { connectionString: target.connectionString } : {}),
      ...(target.engine === "sqlite" && !isMemory ? { readOnly: true } : {}),
    });
    try {
      const status = await host.schemaStatus(driver, moduleSelection);
      const rendered = host.renderSchema(engine, moduleSelection);
      const warnings = rendered.optionalModules.length > 0
        ? [`optional-module table DDL is resolved from the module registry at apply time: ${rendered.optionalModules.join(", ")}`]
        : [];
      return planOnlyEnvelope({
        command: "db.migrate",
        planPrecision: "estimated",
        planMechanism: "pure_plan",
        actions: [{
          action: "apply_schema_plan",
          target: target.path ?? target.engine,
          summary: "compute pending schema DDL against existing database without DDL execution",
        }],
        plan: {
          engine: target.engine,
          dbExists: true,
          currentSchemaVersion: status.schemaVersion,
          pendingTables: status.missingTables,
          pendingStatements: rendered.statements.length,
          modules: rendered.modules,
          optionalModules: rendered.optionalModules,
        },
        warnings,
      });
    } finally {
      await driver.close();
    }
  }
  if (target.path) mkdirSync(dirname(target.path), { recursive: true });
  const driver = await host.openDriver({
    engine: target.engine,
    ...(target.path ? { path: target.path } : {}),
    ...(target.connectionString ? { connectionString: target.connectionString } : {}),
  });
  try {
    const rendered = await host.applySchema(driver, moduleSelection);
    return {
      engine: rendered.engine,
      ...(target.path ? { dbPath: target.path } : {}),
      schemaVersion: await host.readSchemaVersionSafe(driver),
      modules: rendered.modules,
      tableCount: rendered.tables.length,
      tables: rendered.tables,
      statements: rendered.statements.length,
    };
  } finally {
    await driver.close();
  }
}

async function commandDbStatus(flags: Flags, ctx: Context): Promise<Record<string, unknown>> {
  const target = dbTarget(flags, ctx.env);
  const moduleSelection = selectedModules(flags);
  if (target.engine !== "postgres" && target.path && !existsSync(target.path)) {
    return {
      engine: target.engine,
      dbPath: target.path,
      exists: false,
      schemaVersion: 0,
      modules: moduleSelection.modules ?? (moduleSelection.profile === "all" ? ["all"] : ["core"]),
    };
  }
  const host = await import("@shing.wong/sure-accounting-host-node");
  const driver = await host.openDriver({
    engine: target.engine,
    ...(target.path ? { path: target.path } : {}),
    ...(target.connectionString ? { connectionString: target.connectionString } : {}),
    readOnly: target.engine === "sqlite",
  });
  try {
    const status = await host.schemaStatus(driver, moduleSelection);
    return {
      engine: status.engine,
      ...(target.path ? { dbPath: target.path } : {}),
      exists: true,
      schemaVersion: status.schemaVersion,
      expectedVersion: status.expectedVersion,
      modules: status.modules,
      tableCount: status.expectedTables.length,
      tables: status.expectedTables,
      expectedTables: status.expectedTables,
      actualTables: status.actualTables,
      actualTableCount: status.actualTables.length,
      missingTables: status.missingTables,
      unexpectedTables: status.unexpectedTables,
    };
  } finally {
    await driver.close();
  }
}

async function commandHelpSchema(): Promise<Record<string, unknown>> {
  return {
    package: PACKAGE_NAME,
    version: CLI_VERSION,
    commands: COMMAND_SCHEMA,
    envelope: AGENT_ENVELOPE,
    exitCodes: EXIT_CODES,
  };
}

const GL_COMMANDS = new Set([
  "company.list",
  "company.create",
  "coa.list",
  "coa.apply",
  "account.add",
  "account.list",
  "account.tree",
  "account.update",
  "account.archive",
  "journal.draft",
  "journal.update",
  "journal.approve",
  "journal.post",
  "journal.reverse",
  "journal.void",
  "journal.list",
  "journal.get",
  "register",
  "trial-balance",
  "period.list",
  "period.open",
  "period.close",
  "period.soft-close",
  "period.hard-close",
  "period.year-end-close",
  "gnucash.import",
  "gnucash.export",
  "quickbooks.import",
  "quickbooks.export",
  "report",
]);

const WORM_COMMANDS = new Set([
  "worm.status",
  "worm.sync",
  "worm.verify",
  "worm.export-proof",
  "worm.backup",
  "worm.keygen-backup",
  "worm.restore",
]);

function defaultUiDir(): string {
  try {
    if (typeof import.meta.resolve === "function") {
      const uiPackage = fileURLToPath(import.meta.resolve("@shing.wong/sure-accounting-ui/package.json"));
      const packaged = join(dirname(uiPackage), "dist");
      if (existsSync(join(packaged, "index.html"))) return packaged;
    }
  } catch {
    // fall through to the repository-relative path
  }
  return fileURLToPath(new URL("../../../ui/dist", import.meta.url));
}


async function commandServeDryPreflight(flags: Flags, ctx: Context): Promise<Record<string, unknown>> {
  const rawHost = flagString(flags, "host") ?? ctx.env.SURE_ACCOUNTING_HOST ?? "127.0.0.1";
  const rawPort = flagString(flags, "port") ?? ctx.env.SURE_ACCOUNTING_PORT;
  let port = 0;
  if (rawPort !== undefined && rawPort !== "") {
    if (!/^\d+$/.test(rawPort)) throw new CliError("E_CLI_ARGS", "--port must be an integer between 0 and 65535", 2);
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliError("E_CLI_ARGS", "--port must be an integer between 0 and 65535", 2);
  }
  const uiDir = flagString(flags, "ui-dir") ?? ctx.env.SURE_ACCOUNTING_UI_DIR ?? ctx.env.SURE_APP_UI_DIR ?? defaultUiDir();
  if (!existsSync(uiDir)) throw new CliError("E_CLI_FAILED", `UI bundle directory does not exist: ${uiDir}`, 1);
  const target = dbTarget(flags, ctx.env);
  if (target.engine !== "postgres" && target.path && !target.path.startsWith(":") && !existsSync(target.path)) {
    throw new CliError("E_DB_NOT_FOUND", `database file does not exist (preflight will not create one): ${target.path}`, 1);
  }
  return preflightEnvelope({
    command: "serve",
    ready: true,
    details: { host: rawHost, port, uiDir, engine: target.engine, dbPath: target.path ?? null, bound: false },
  });
}

async function commandServe(flags: Flags, ctx: Context, stdout: (text: string) => void): Promise<number> {
  const rawHost = flagString(flags, "host") ?? ctx.env.SURE_ACCOUNTING_HOST ?? "127.0.0.1";
  const rawPort = flagString(flags, "port") ?? ctx.env.SURE_ACCOUNTING_PORT;
  let port = 0;
  if (rawPort !== undefined && rawPort !== "") {
    if (!/^\d+$/.test(rawPort)) {
      throw new CliError("E_CLI_ARGS", "--port must be an integer between 0 and 65535", 2);
    }
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new CliError("E_CLI_ARGS", "--port must be an integer between 0 and 65535", 2);
    }
  }
  const uiDir =
    flagString(flags, "ui-dir") ??
    ctx.env.SURE_ACCOUNTING_UI_DIR ??
    ctx.env.SURE_APP_UI_DIR ??
    defaultUiDir();
  const target = dbTarget(flags, ctx.env);
  if (target.path) mkdirSync(dirname(target.path), { recursive: true });
  const moduleSelection = selectedModules(flags);
  const baseCurrency = (flagString(flags, "base-currency") ?? "USD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(baseCurrency)) {
    throw new CliError("E_CLI_ARGS", "--base-currency must be a 3-letter ISO 4217 code", 2);
  }
  const allowRemote = flagBool(flags, "allow-remote");
  const trustProxy = flagBool(flags, "trust-proxy");
  const secureEnv = ctx.env.SURE_ACCOUNTING_SECURE_COOKIES;
  const secureExplicit = flags.values.has("secure-cookies")
    ? flagBool(flags, "secure-cookies")
    : secureEnv !== undefined
      ? ["1", "true", "yes", "on"].includes(String(secureEnv).toLowerCase())
      : undefined;
  const secureCookies = secureExplicit ?? (allowRemote || !["127.0.0.1", "localhost", "::1", "[::1]"].includes(rawHost.trim().toLowerCase()));
  const serverModule = await import("@shing.wong/sure-accounting-host-node/server");
  const handle = await serverModule.startAccountingServer({
    uiDir,
    host: rawHost,
    port,
    noOpen: flagBool(flags, "no-open"),
    allowRemote,
    trustProxy,
    secureCookies,
    ...(target.path ? { path: target.path } : {}),
    ...(target.connectionString ? { connectionString: target.connectionString } : {}),
    engine: target.engine,
    ...moduleSelection,
    ...(flagString(flags, "book-name") !== undefined ? { bookName: flagString(flags, "book-name")! } : {}),
    baseCurrency,
    log: (message: string) => {
      process.stderr.write(`${message}\n`);
    },
  });
  stdout(`UI on ${handle.uiUrl}\n`);
  stdout(`relay on ${handle.relayUrl}\n`);
  await new Promise<void>((resolveClose) => {
    let closing = false;
    const shutdown = (): void => {
      if (closing) return;
      closing = true;
      void handle.close().finally(() => resolveClose());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return 0;
}

const OPTIN_COMMAND_PREFIXES = [
  "customer.",
  "vendor.",
  "invoice.",
  "bill.",
  "payment.",
  "payment-batch.",
  "bank.",
  "fx.",
  "dimension.",
  "budget.",
  "scheduled.",
  "ai.",
  "branding.",
  "demo.",
];

async function dispatch(name: string, flags: Flags, ctx: Context): Promise<Record<string, unknown>> {
  if (GL_COMMANDS.has(name) || WORM_COMMANDS.has(name)) {
    if (name.startsWith("quickbooks.")) {
      const { runQuickBooksCommand } = await import("./quickbooks.js");
      return runQuickBooksCommand(name, flags, ctx);
    }
    const { runGlCommand } = await import("./gl.js");
    return runGlCommand(name, flags, ctx);
  }
  if (name.startsWith("branding.") || name.startsWith("demo.")) {
    const { runOperationsCommand } = await import("./operations.js");
    return runOperationsCommand(name, flags, ctx);
  }
  if (OPTIN_COMMAND_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    const { runSubledgerCommand } = await import("./subledgers.js");
    return runSubledgerCommand(name, flags, ctx);
  }
  switch (name) {
    case "doctor":
      if (flagBool(flags, "dry-run")) return readNoopEnvelope(await commandDoctor(flags, ctx));
      return commandDoctor(flags, ctx);
    case "init":
      return commandInit(flags, ctx);
    case "db.migrate":
      return commandDbMigrate(flags, ctx);
    case "db.status":
      if (flagBool(flags, "dry-run")) return readNoopEnvelope(await commandDbStatus(flags, ctx));
      return commandDbStatus(flags, ctx);
    case "serve":
      if (flagBool(flags, "dry-run")) return commandServeDryPreflight(flags, ctx);
      throw new CliError("E_CLI_UNSUPPORTED", "serve is a long-running command and is not available under --agent", 2);
    case "help.schema":
      if (flagBool(flags, "dry-run")) return readNoopEnvelope(await commandHelpSchema());
      return commandHelpSchema();
    default:
      throw new CliError("E_CLI_UNSUPPORTED", `unknown command '${name}'`, 2);
  }
}

function rationalText(value: unknown): string {
  if (!isRecord(value)) return String(value);
  return `${String(value.num)}/${String(value.denom)}`;
}

function humanOutput(command: string, data: Record<string, unknown>): string {
  if (data.dryRun === true) {
    return jsonStringify(data, 2);
  }
  if (command === "doctor") {
    const core = data.core as Record<string, unknown>;
    return [
      versionLine(),
      `node ${String(data.node)} (${String(data.platform)}/${String(data.arch)})`,
      `core.wasm ABI ${String(core.abiVersion)} · ${String(core.bytes)} bytes · imports ${String(core.imports)} (zero-I/O: ${core.zeroIo ? "yes" : "NO"})`,
      `sure-store contract ${String((data.sureStore as Record<string, unknown>).specVersion)}`,
      `engines: ${Object.entries(data.engines as Record<string, boolean>).map(([k, v]) => `${k}=${v ? "available" : "missing"}`).join(" ")}`,
      data.database ? `database: ${JSON.stringify(data.database)}` : "",
      "checks: all passed",
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (command === "init") {
    return [
      `initialised ${String(data.engine)} database${data.dbPath ? ` at ${String(data.dbPath)}` : ""}`,
      `schema v${String(data.schemaVersion)} · ${String(data.tableCount)} tables · modules: ${(data.modules as string[]).join(", ")}`,
      `book ${String(data.bookId)} "${String(data.bookName)}" · base currency ${String(data.baseCurrency)}`,
    ].join("\n");
  }
  if (command === "db.migrate" || command === "db.status") {
    return [
      `${command.replace(".", " ")} · ${String(data.engine)}${data.dbPath ? ` (${String(data.dbPath)})` : ""}`,
      `schema v${String(data.schemaVersion)} · ${String(data.tableCount)} tables`,
      `tables: ${(data.tables as string[]).join(", ")}`,
    ].join("\n");
  }
  if (command === "coa.list") {
    const templates = (data.templates as Array<Record<string, unknown>>) ?? [];
    return [
      `${String(templates.length)} COA templates (MIT clean-room):`,
      ...templates.map(
        (item) => `  ${String(item.id)} — ${String(item.name)} (${String(item.accountCount)} accounts)`,
      ),
    ].join("\n");
  }
  if (command === "coa.apply") {
    return `applied COA template ${String(data.templateId)}: ${String(data.applied)} created, ${String(data.skipped)} already present`;
  }
  if (command === "account.list") {
    const accounts = (data.accounts as Array<Record<string, unknown>>) ?? [];
    return accounts
      .map(
        (item) =>
          `${String(item.code ?? "")} ${String(item.name)} [${String(item.accountType)}${item.placeholder ? ", placeholder" : ""}${item.archived ? ", archived" : ""}] ${String(item.id)}`,
      )
      .join("\n");
  }
  if (command === "account.tree") {
    const lines: string[] = [];
    const walk = (nodes: Array<Record<string, unknown>>, depth: number): void => {
      for (const node of nodes) {
        lines.push(`${"  ".repeat(depth)}${String(node.code ?? "")} ${String(node.name)} [${String(node.accountType)}]`);
        walk((node.children as Array<Record<string, unknown>>) ?? [], depth + 1);
      }
    };
    walk((data.tree as Array<Record<string, unknown>>) ?? [], 0);
    return lines.join("\n");
  }
  if (command.startsWith("account.")) {
    const account = data.account as Record<string, unknown> | undefined;
    if (account) {
      return `${String(account.code ?? "")} ${String(account.name)} [${String(account.accountType)}] v${String(account.version)} ${String(account.id)}${account.archived ? " (archived)" : ""}`;
    }
  }
  if (command === "journal.list") {
    const txs = (data.transactions as Array<Record<string, unknown>>) ?? [];
    return txs
      .map(
        (tx) =>
          `${String(tx.postDate)} ${String(tx.id)} [${String(tx.status)}] ${String(tx.description ?? "")}`,
      )
      .join("\n");
  }
  if (command.startsWith("journal.")) {
    const tx = data.transaction as Record<string, unknown> | undefined;
    if (tx) {
      const splits = (tx.splits as Array<Record<string, unknown>>) ?? [];
      return [
        `journal ${String(tx.id)} · ${String(tx.status)} · ${String(tx.postDate)} · ${String(tx.description ?? "")}`,
        ...splits.map(
          (split) =>
            `  ${String(split.accountId)} ${rationalText(split.value)} ${String(split.memo ?? "")}`,
        ),
      ].join("\n");
    }
  }
  if (command === "register") {
    const account = data.account as Record<string, unknown>;
    const entries = (data.entries as Array<Record<string, unknown>>) ?? [];
    return [
      `register ${String(account.code ?? "")} ${String(account.name)}`,
      `opening ${rationalText(data.openingBalance)}`,
      ...entries.map(
        (entry) =>
          `  ${String(entry.postDate)} ${String(entry.txId)} ${rationalText(entry.value)} running ${rationalText(entry.runningBalance)} ${String(entry.description ?? "")}`,
      ),
      `closing ${rationalText(data.closingBalance)}`,
    ].join("\n");
  }
  if (command === "trial-balance") {
    const accounts = (data.accounts as Array<Record<string, unknown>>) ?? [];
    return [
      `trial balance${data.asOf ? ` as of ${String(data.asOf)}` : ""} · ${data.balanced ? "BALANCED" : "UNBALANCED"}`,
      ...accounts.map(
        (item) =>
          `  ${String(item.code ?? "")} ${String(item.name)} debit ${rationalText(item.debit)} credit ${rationalText(item.credit)}`,
      ),
      `  totals debit ${rationalText(data.totalDebit)} credit ${rationalText(data.totalCredit)} difference ${rationalText(data.difference)}`,
    ].join("\n");
  }
  if (command === "demo.status") {
    const status = data.status as Record<string, unknown>;
    return [
      `Example Company demo: ${String(status.companyStatus)} · isDemo=${Boolean(status.isDemo)} · seeded=${Boolean(status.seeded)} · WORM=${String(status.wormEnabled)}`,
      status.asOf ? `as-of ${String(status.asOf)} · book ${String(status.bookId ?? "n/a")}` : `book ${String(status.bookId ?? "n/a")}`,
      `counts ${JSON.stringify(status.counts ?? {})}`,
    ].join("\n");
  }
  if (command === "demo.create" || command === "demo.reset") {
    const status = data.status as Record<string, unknown>;
    return [
      command === "demo.reset" ? "Example Company demo reset" : `Example Company demo ${data.existing ? "already installed" : "created"}`,
      `company ${String(status.companyId)} · as-of ${String(status.asOf ?? "n/a")} · WORM disabled`,
      `counts ${JSON.stringify(status.counts ?? {})} · reports validated ${String(data.reportsValidated ?? 0)}`,
      data.invoiceDocument ? `branded invoice ${String((data.invoiceDocument as Record<string, unknown>).invoiceNumber)} (${String((data.invoiceDocument as Record<string, unknown>).format)})` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (command === "demo.remove") {
    return data.removed
      ? `Example Company demo removed (${String(data.deletedRows)} rows deleted; production data untouched)`
      : "Example Company demo is not installed";
  }
  if (command === "company.list") {
    const companies = (data.companies as Array<Record<string, unknown>>) ?? [];
    return [
      `companies (${companies.length})`,
      ...companies.map(
        (item) =>
          `  ${String(item.id)} ${String(item.name)} [${String(item.baseCurrency)}] FY-start ${String(item.fiscalYearStartMonth)}${item.isDemo ? " (demo)" : ""}`,
      ),
    ].join("\n");
  }
  if (command === "company.create") {
    const company = data.company as Record<string, unknown>;
    return `created company ${String(company.id)} "${String(company.name)}" [${String(company.baseCurrency)}] · book ${String(data.bookId)}`;
  }
  if (command.startsWith("branding.")) {
    const branding = data.branding as Record<string, unknown>;
    if (!branding) return jsonStringify(data, 2);
    return [
      `${String(branding.displayName)} (${String(branding.legalName)}) · version ${String(branding.version)}`,
      branding.logoSha256 ? `logo sha256 ${String(branding.logoSha256)} alt "${String(branding.logoAlt ?? "")}"` : "no logo (wordmark fallback)",
      `prefix ${String(branding.invoicePrefix)} · accent ${String(branding.accentColor)}`,
    ].join("\n");
  }
  if (command === "report") {
    if (typeof data.content === "string") return data.content.replace(/\n$/, "");
    return `report ${String(data.reportType)} (${String(data.format)}) -> ${String(data.out)} · ${String(data.bytes)} bytes · sheets ${String(data.sheetCount ?? 1)} · sha256 ${String(data.sha256)} · guards ${Number(data.guardCount ?? 0)}`;
  }
  if (command === "period.list") {
    const periods = (data.periods as Array<Record<string, unknown>>) ?? [];
    return periods
      .map((period) => `${String(period.name)} ${String(period.startDate)}..${String(period.endDate)} [${String(period.status)}]`)
      .join("\n");
  }
  if (command === "period.year-end-close") {
    const period = data.period as Record<string, unknown> | undefined;
    const tx = data.closingTransaction as Record<string, unknown> | null | undefined;
    return [
      `period ${String(period?.name ?? "")} ${String(period?.startDate ?? "")}..${String(period?.endDate ?? "")} [${String(period?.status ?? "")}]`,
      tx ? `closing transaction ${String(tx.id)} (${String(tx.description ?? "")})` : "no closing transaction needed",
    ].join("\n");
  }
  if (command.startsWith("period.")) {
    const period = data.period as Record<string, unknown> | undefined;
    if (period) {
      return `period ${String(period.name)} ${String(period.startDate)}..${String(period.endDate)} [${String(period.status)}]`;
    }
  }
  if (command === "worm.status") {
    return [
      `WORM ${data.enabled ? "enabled" : "disabled"}${data.mode ? ` (${String(data.mode)})` : ""} · backend ${String(data.backend ?? "none")} · entries ${String(data.entries ?? 0)} · pending ${String(data.pending ?? 0)}`,
      data.head ? `head seq ${String((data.head as Record<string, unknown>).seqNo)} ${String((data.head as Record<string, unknown>).hash)}` : "",
      data.bucket ? `bucket ${String(data.bucket)} · prefix ${String(data.prefix ?? "")} · lock ${String(data.lockMode ?? "")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (command === "worm.sync") {
    return `WORM sync: ${String(data.synced ?? 0)} archived, ${String(data.failed ?? 0)} failed, pending ${String(data.pending ?? 0)}`;
  }
  if (command === "worm.verify") {
    return `WORM verify (${String(data.mode)}) ${data.ok ? "OK" : "FAILED"} · s3 ${String(data.s3Count ?? 0)} · db ${String(data.dbCount ?? "n/a")} · head seq ${String(data.headSeqNo ?? 0)}`;
  }
  if (command === "worm.backup") {
    return `WORM backup ${String(data.manifestId)} · epoch ${String(data.epochKey)} · ${String(data.mode)} · retainUntil ${String(data.retainUntil)} · chunks ${String(data.totalChunks)} (uploaded ${String(data.uploadedChunks)}, deduped ${String(data.dedupedChunks)})`;
  }
  if (command === "worm.restore") {
    return `WORM restore ${String(data.manifestId)} · ${String(data.chunksRestored ?? 0)} chunks · ${String(data.bytes ?? 0)} bytes${data.replay ? ` · replayed ${String((data.replay as Record<string, unknown>).replayed ?? 0)} events` : ""}`;
  }
  if (command === "worm.keygen-backup") {
    return `WORM offline backup keys written to ${String(data.outDir)} (public key: ${String(data.publicKeyPath)}; keep ${String(data.secretKeyPath)} offline)`;
  }
  if (command === "worm.export-proof") {
    return jsonStringify(data, 2);
  }
  return jsonStringify(data, 2);
}

function formatError(error: unknown, agent: boolean, command: string | null, env: NodeJS.ProcessEnv): { payload?: Record<string, unknown>; code: string; message: string; exitCode: number; details?: unknown } {
  if (error instanceof CliError) {
    return { code: error.code, message: error.message, exitCode: error.exitCode, details: error.details };
  }
  const record = error as { code?: unknown; exitCode?: unknown; message?: unknown; details?: unknown } | null;
  if (record && typeof record.code === "string" && record.code.startsWith("E_")) {
    const exitCode = typeof record.exitCode === "number" ? record.exitCode : 1;
    const result = {
      code: record.code,
      message: typeof record.message === "string" ? record.message : String(error),
      exitCode,
      ...(record.details !== undefined ? { details: record.details } : {}),
    };
    void agent;
    void command;
    void env;
    return result;
  }
  return {
    code: "E_CLI_FAILED",
    message: error instanceof Error ? error.message : String(error),
    exitCode: 1,
  };
}

export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export async function main(argv: string[] = process.argv.slice(2), io: CliIo = {}): Promise<number> {
  const env = process.env;
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const agentAt = argv.indexOf("--agent");
  const agentStdin = argv.includes("--agent-stdin");
  const agentMode = agentAt !== -1 || agentStdin;

  if (agentMode) {
    let commandForError: string | null = null;
    try {
      let raw: string | undefined;
      let fromStdin = false;
      if (agentStdin) {
        if (argv.length !== 1) {
          throw new CliError("E_CLI_AGENT", "--agent-stdin does not take other arguments", 2);
        }
        raw = await readStdin();
        fromStdin = true;
      } else {
        raw = argv[agentAt + 1];
        if (raw === undefined) {
          throw new CliError("E_CLI_AGENT", "--agent needs a JSON envelope", 2);
        }
        const extras = argv.filter((_arg, index) => index !== agentAt && index !== agentAt + 1);
        if (extras.length > 0) {
          throw new CliError("E_CLI_AGENT", "--agent does not take other arguments", 2);
        }
        if (raw === "-") {
          raw = await readStdin();
          fromStdin = true;
        }
      }
      const envelope = parseAgentEnvelope(raw, fromStdin);
      commandForError = envelope.command;
      const alias = aliasFor(envelope.command);
      if (!Object.prototype.hasOwnProperty.call(COMMAND_SCHEMA, alias)) {
        throw new CliError("E_CLI_UNSUPPORTED", `unknown command '${envelope.command}'`, 2);
      }
      const allowedFlags = new Set(COMMAND_SCHEMA[alias]!.flags);
      const flags = normalizeAgentArgs(envelope.merged, allowedFlags);
      assertFlagsAllowed(alias, flags);
      const ctx: Context = { json: true, env, inputs: envelope.secrets };
      const data = await dispatch(alias, flags, ctx);
      stdout(
        `${jsonStringify({
          ok: true,
          command: alias,
          data,
          meta: { version: CLI_VERSION },
        })}\n`,
      );
      return 0;
    } catch (error) {
      const formatted = formatError(error, true, commandForError, env);
      const payload: Record<string, unknown> = {
        ok: false,
        command: commandForError,
        code: formatted.code,
        error: formatted.message,
        exitCode: formatted.exitCode,
        meta: { version: CLI_VERSION },
      };
      if (formatted.details !== undefined) payload.details = formatted.details;
      stdout(`${jsonStringify(payload)}\n`);
      return formatted.exitCode;
    }
  }

  const [first] = argv;
  if (first === undefined) {
    stderr(USAGE);
    return 2;
  }
  if (first === "--help" || first === "-h" || first === "help") {
    stdout(USAGE);
    return 0;
  }
  if (first === "--version" || first === "-v" || first === "-V") {
    stdout(`${versionLine()}\n`);
    return 0;
  }
  if (first === "--license") {
    const { loadVerticalRegistry, licenseCliNotice } = await import(
      "@shing.wong/sure-accounting-host-node/vertical-kernel"
    );
    stdout(licenseCliNotice(await loadVerticalRegistry()));
    return 0;
  }
  try {
    for (const arg of argv) {
      if (!arg.startsWith("--")) continue;
      const rawName = arg.slice(2);
      checkSecretFlag(rawName.includes("=") ? rawName.slice(0, rawName.indexOf("=")) : rawName);
    }
    const resolved = resolveCommand(argv);
    if (!resolved) {
      throw new CliError("E_CLI_UNSUPPORTED", `'${argv.join(" ")}' is not a command`, 2);
    }
    const flags = parseArgs(resolved.rest);
    if (flagBool(flags, "help")) {
      stdout(USAGE);
      return 0;
    }
    if (flagBool(flags, "version")) {
      stdout(`${versionLine()}\n`);
      return 0;
    }
    assertFlagsAllowed(resolved.name, flags);
    if (resolved.name === "serve" && !flagBool(flags, "dry-run")) {
      return await commandServe(flags, { json: false, env, inputs: {} }, stdout);
    }
    const data = await dispatch(resolved.name, flags, { json: false, env, inputs: {} });
    const humanPrefix = flagBool(flags, "dry-run") ? "[DRY RUN — no changes written]\n" : "";
    stdout(`${humanPrefix}${humanOutput(resolved.name, data)}\n`);
    return 0;
  } catch (error) {
    const formatted = formatError(error, false, null, env);
    stderr(`${formatted.code}: ${formatted.message}\n`);
    return formatted.exitCode;
  }
}

/** Helper for tests and callers that need database file stat metadata. */
export function fileStat(path: string): { size: number } | null {
  try {
    return { size: statSync(path).size };
  } catch {
    return null;
  }
}
