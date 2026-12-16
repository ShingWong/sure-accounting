// SPDX-License-Identifier: MIT
// Regenerate the committed report golden snapshots from test/fixtures/*.json
// using the built package. Run after an intentional layout/format change:
//   npm run build -w @shing.wong/sure-accounting-reports && node packages/reports/scripts/update-goldens.mjs
// The golden tests compare exact HTML, JSON and CSV bytes for every report.

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const FIXTURES = join(ROOT, "test", "fixtures");
const GOLDENS = join(ROOT, "test", "goldens");
const SPDX = "SPDX-License-Identifier: MIT";

const { renderReportPayload } = await import(join(ROOT, "dist", "index.js"));
mkdirSync(GOLDENS, { recursive: true });

for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith(".json")).sort()) {
  const fixture = JSON.parse(readFileSync(join(FIXTURES, file), "utf8"));
  const payload = fixture.payload;
  const artifact = renderReportPayload(payload, { format: "html" });
  const sha = (value) => createHash("sha256").update(value, "utf8").digest("hex");
  const golden = {
    $comment: SPDX,
    reportType: artifact.reportType,
    sheetCount: artifact.sheetCount,
    guards: artifact.guards,
    htmlSha256: sha(artifact.html),
    jsonSha256: sha(artifact.json),
    csvSha256: sha(artifact.csv),
    html: artifact.html,
    json: artifact.json,
    csv: artifact.csv,
  };
  writeFileSync(join(GOLDENS, `${artifact.reportType}.golden.json`), `${JSON.stringify(golden, null, 2)}\n`, "utf8");
  console.log(`golden ${artifact.reportType}: sheets=${artifact.sheetCount} html=${artifact.html.length}B json=${artifact.json.length}B csv=${artifact.csv.length}B`);
}
