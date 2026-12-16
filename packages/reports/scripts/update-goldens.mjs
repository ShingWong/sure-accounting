// SPDX-License-Identifier: MIT
// Regenerate the committed report golden snapshots from test/fixtures/*.json
// using the built package. Run after an intentional layout/format change:
//   npm run build -w @shing.wong/sure-accounting-reports && node packages/reports/scripts/update-goldens.mjs
// The golden tests compare exact HTML, JSON and CSV bytes for every report.

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const FIXTURES = join(ROOT, "test", "fixtures");
const GOLDENS = join(ROOT, "test", "goldens");
const SPDX = "SPDX-License-Identifier: MIT";

const { renderReportPayload } = await import(pathToFileURL(join(ROOT, "dist", "index.js")).href);
mkdirSync(GOLDENS, { recursive: true });

for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith(".json")).sort()) {
  const fixture = JSON.parse(readFileSync(join(FIXTURES, file), "utf8"));
  const payload = fixture.payload;
  const htmlArtifact = renderReportPayload(payload, { format: "html" });
  const jsonArtifact = renderReportPayload(payload, { format: "json" });
  const csvArtifact = renderReportPayload(payload, { format: "csv" });
  const sha = (value) => createHash("sha256").update(value, "utf8").digest("hex");
  const golden = {
    $comment: SPDX,
    reportType: htmlArtifact.reportType,
    sheetCount: htmlArtifact.sheetCount,
    guards: htmlArtifact.guards,
    htmlSha256: sha(htmlArtifact.html),
    jsonSha256: sha(jsonArtifact.json),
    csvSha256: sha(csvArtifact.csv),
    html: htmlArtifact.html,
    json: jsonArtifact.json,
    csv: csvArtifact.csv,
  };
  writeFileSync(join(GOLDENS, `${htmlArtifact.reportType}.golden.json`), `${JSON.stringify(golden, null, 2)}\n`, "utf8");
  console.log(`golden ${htmlArtifact.reportType}: sheets=${htmlArtifact.sheetCount} html=${htmlArtifact.html.length}B json=${jsonArtifact.json.length}B csv=${csvArtifact.csv.length}B`);
}
