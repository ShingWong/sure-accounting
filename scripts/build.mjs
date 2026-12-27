// SPDX-License-Identifier: MIT
// Root build orchestrator: regenerate optional-module registries from build
// flags, build standard workspaces, conditionally build enabled optional
// workspaces, then build host-node, CLI and the UI bundle.

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OPTIONAL_WORKSPACES } from "./build-flags.mjs";
import { readBuildFlagsSafe } from "./build-flags-internal.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function runWorkspace(workspace) {
  const result = spawnSync(npm, ["run", "build", "-w", workspace], {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    process.exit();
  }
}

const flags = readBuildFlagsSafe();

runWorkspace("@shing.wong/sure-accounting-model");
runWorkspace("@shing.wong/sure-accounting-core");
runWorkspace("@shing.wong/sure-accounting-reports");
for (const key of ["inventory", "payroll", "projects"]) {
  if (flags[key]) runWorkspace(OPTIONAL_WORKSPACES[key].name);
}
runWorkspace("@shing.wong/sure-accounting-host-node");
runWorkspace("@shing.wong/sure-accounting-cli");
runWorkspace("@shing.wong/sure-accounting-ui");
