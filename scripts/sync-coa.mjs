// SPDX-License-Identifier: MIT
// Mirror the repository-root catalog/coa/*.json templates into the host-node
// package before building/packing so published tarballs resolve COA templates
// without depending on the repository checkout.

import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = resolve(ROOT, "catalog", "coa");
const TARGET = resolve(ROOT, "packages", "host-node", "catalog", "coa");

const files = readdirSync(SOURCE)
  .filter((name) => name.endsWith(".json"))
  .sort();
if (files.length === 0) {
  console.error(`sync-coa FAILED — no JSON templates found in ${SOURCE}`);
  process.exit(1);
}

rmSync(TARGET, { recursive: true, force: true });
mkdirSync(TARGET, { recursive: true });
for (const file of files) copyFileSync(join(SOURCE, file), join(TARGET, file));
console.log(`sync-coa: copied ${files.length} COA templates into packages/host-node/catalog/coa`);
