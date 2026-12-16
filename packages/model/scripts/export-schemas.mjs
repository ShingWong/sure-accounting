// SPDX-License-Identifier: MIT
// Export the canonical JSON Schema objects to inspectable .schema.json files.
// Run by the model build; the test suite verifies the files match the exports.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const { CANONICAL_SCHEMAS, SCHEMA_NAMES } = await import(pathToFileURL(join(pkg, "dist", "schemas.js")).href);
const outDir = join(pkg, "schemas");
mkdirSync(outDir, { recursive: true });

const index = [];
for (const name of SCHEMA_NAMES) {
  const file = `${name}.schema.json`;
  writeFileSync(join(outDir, file), `${JSON.stringify(CANONICAL_SCHEMAS[name], null, 2)}\n`);
  index.push({ name, file, $id: CANONICAL_SCHEMAS[name].$id });
}
writeFileSync(
  join(outDir, "index.json"),
  `${JSON.stringify({ $comment: "SPDX-License-Identifier: MIT", version: "1", schemas: index }, null, 2)}\n`,
);

if (process.argv.includes("--check")) {
  const loaded = JSON.parse(readFileSync(join(outDir, "index.json"), "utf8"));
  if (loaded.schemas.length !== SCHEMA_NAMES.length) {
    console.error("schema index drift detected");
    process.exit(1);
  }
}
