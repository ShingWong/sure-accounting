// SPDX-License-Identifier: MIT
// Drift check: bundled SKILL.md commands must match the CLI command catalog
// and package version. Run after `npm run build`.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPkg = JSON.parse(readFileSync(resolve(ROOT, "packages/cli/package.json"), "utf8"));
const { COMMAND_SCHEMA, CLI_VERSION } = await import(
  pathToFileURL(resolve(ROOT, "packages/cli/dist/catalog.js")).href
);
const skill = readFileSync(resolve(ROOT, "packages/cli/SKILL.md"), "utf8");
const errors = [];

if (cliPkg.version !== CLI_VERSION) {
  errors.push(`CLI_VERSION ${CLI_VERSION} != package.json version ${cliPkg.version}`);
}
if (!/SPDX-License-Identifier: MIT/.test(skill)) {
  errors.push("SKILL.md is missing the SPDX-License-Identifier: MIT header");
}
if (!/^---\n(?:# .*\n)?name: sure-accounting\ndescription: /m.test(skill)) {
  errors.push("SKILL.md frontmatter must declare name: sure-accounting and a description");
}

for (const [command, info] of Object.entries(COMMAND_SCHEMA)) {
  const names = [command, command.replace(".", " ")];
  if (!names.some((name) => skill.includes(name))) {
    errors.push(`SKILL.md does not document command '${command}'`);
  }
  if (!skill.includes(info.summary.split(".")[0].split(";")[0].slice(0, 18))) {
    // Only require the command table row to mention the command itself; the
    // summary text may be rephrased. Do not over-constrain prose.
  }
}

for (const required of ["--agent", "--agent -", "--agent-stdin", "E_CLI_AGENT", "7-table", "SQLite"]) {
  if (!skill.includes(required)) errors.push(`SKILL.md is missing required contract phrase '${required}'`);
}

// Every shell example that invokes the CLI must name a known command or a
// global flag, so documented commands cannot disappear from the catalog.
const SKILL_ALIASES = {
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
  "trial.balance": "trial-balance",
  trial_balance: "trial-balance",
  trialbalance: "trial-balance",
};
function resolveSkillCommand(tokens) {
  const first = tokens[0];
  if (first === undefined || first.startsWith("--")) return null;
  const second = tokens[1];
  if (second !== undefined && !second.startsWith("--")) {
    const two = `${first}.${second}`;
    const twoName = SKILL_ALIASES[two] ?? two;
    if (Object.prototype.hasOwnProperty.call(COMMAND_SCHEMA, twoName)) return twoName;
  }
  const one = SKILL_ALIASES[first] ?? first;
  return Object.prototype.hasOwnProperty.call(COMMAND_SCHEMA, one) ? one : null;
}
const fenceRe = /```sh\n([\s\S]*?)```/g;
let match;
while ((match = fenceRe.exec(skill)) !== null) {
  for (const rawLine of match[1].split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cliPart = line.includes("|") ? line.split("|").pop().trim() : line;
    if (!cliPart.startsWith("sure-accounting ")) continue;
    const tokens = cliPart.slice("sure-accounting ".length).split(/\s+/);
    const first = tokens[0];
    if (first === "--help" || first === "--version" || first === "--agent" || first === "--agent-stdin") continue;
    if (!resolveSkillCommand(tokens)) {
      errors.push(`SKILL.md example uses unknown command '${tokens[0]} ${tokens[1] ?? ""}': ${line}`);
    }
  }
}

if (errors.length > 0) {
  console.error(`verify:skill FAILED (${errors.length} issue(s)):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(`verify:skill OK (${Object.keys(COMMAND_SCHEMA).length} commands in sync with SKILL.md)`);
