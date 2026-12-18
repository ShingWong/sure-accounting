// SPDX-License-Identifier: MIT
// Regenerate the committed report and invoice-document golden snapshots from
// test/fixtures/*.json using the built package. Run after an intentional
// layout/format change:
//   npm run build -w @shing.wong/sure-accounting-reports && node packages/reports/scripts/update-goldens.mjs
// The golden tests compare exact HTML, JSON and (for reports) CSV bytes.

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const FIXTURES = join(ROOT, "test", "fixtures");
const GOLDENS = join(ROOT, "test", "goldens");
const SPDX = "SPDX-License-Identifier: MIT";

const {
  renderInvoiceDocumentPayload,
  renderReportPayload,
} = await import(pathToFileURL(join(ROOT, "dist", "index.js")).href);
mkdirSync(GOLDENS, { recursive: true });

for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith(".json")).sort()) {
  const fixture = JSON.parse(readFileSync(join(FIXTURES, file), "utf8"));
  const payload = fixture.payload;
  const isInvoice = payload.reportType === "invoice";
  const htmlArtifact = isInvoice
    ? renderInvoiceDocumentPayload(payload, { format: "html" })
    : renderReportPayload(payload, { format: "html" });
  const jsonArtifact = isInvoice
    ? renderInvoiceDocumentPayload(payload, { format: "json" })
    : renderReportPayload(payload, { format: "json" });
  const csvArtifact = isInvoice ? null : renderReportPayload(payload, { format: "csv" });
  const sha = (value) => createHash("sha256").update(value, "utf8").digest("hex");
  const golden = {
    $comment: SPDX,
    reportType: htmlArtifact.reportType,
    sheetCount: htmlArtifact.sheetCount,
    guards: htmlArtifact.guards,
    htmlSha256: sha(htmlArtifact.html),
    jsonSha256: sha(jsonArtifact.json),
    ...(csvArtifact ? { csvSha256: sha(csvArtifact.csv), csv: csvArtifact.csv } : {}),
    html: htmlArtifact.html,
    json: jsonArtifact.json,
  };
  const fileName = isInvoice ? "invoice-document.golden.json" : `${htmlArtifact.reportType}.golden.json`;
  writeFileSync(join(GOLDENS, fileName), `${JSON.stringify(golden, null, 2)}\n`, "utf8");
  console.log(
    `golden ${htmlArtifact.reportType}: sheets=${htmlArtifact.sheetCount} html=${htmlArtifact.html.length}B json=${jsonArtifact.json.length}B${csvArtifact ? ` csv=${csvArtifact.csv.length}B` : ""}`,
  );
}
