// SPDX-License-Identifier: MIT
// Local security/hygiene check: SPDX headers, private IPs, local host paths,
// secret-like literals, and forbidden tracked files (.env*, *.db, .positronic/).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BINARY_EXTS = new Set([
  ".wasm",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".pdf",
  ".ico",
  ".tgz",
  ".zip",
]);
const SPDX_EXTS = new Set([".md", ".ts", ".mjs", ".js", ".yml", ".yaml", ".json"]);
const LEGACY_NO_SPDX = new Set([
  ".security-gate.json",
  "tsconfig.base.json",
  "package-lock.json",
  // Android packaging schema sets additionalProperties:false (no comment key).
  "sure-apk.json",
]);

function trackedFiles() {
  try {
    const out = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
    return out.split("\0").filter(Boolean);
  } catch {
    return [];
  }
}

const errors = [];
const files = trackedFiles();
if (files.length === 0) {
  console.error("security:check FAILED — git ls-files returned no files");
  process.exit(1);
}

const privateIp =
  /(^|[^\d.])(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})([^\d.]|$)/;
const localPath = /\/usr\/local\/devel\/|\/home\/[a-z0-9_-]+\/|\/Users\/[A-Za-z0-9_-]+\//i;
const secretPatterns = [
  { label: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "AWS access key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { label: "OpenAI-style key", re: /\bsk-[A-Za-z0-9]{20,}\b/ },
];

for (const rel of files) {
  if (/^\.positronic\//.test(rel)) {
    errors.push(`${rel}: .positronic/ must never be tracked`);
    continue;
  }
  if (/(^|\/)\.env(\.|$)/.test(rel) && !/\.env\.example$/.test(rel)) {
    errors.push(`${rel}: .env* files must never be tracked`);
    continue;
  }
  if (/\.(db|sqlite|sqlite3)(-wal|-shm)?$/.test(rel)) {
    errors.push(`${rel}: database files must never be tracked`);
    continue;
  }
  const full = resolve(ROOT, rel);
  if (!existsSync(full)) continue;
  if (BINARY_EXTS.has(extname(rel))) continue;
  const content = readFileSync(full, "utf8");
  const base = rel.split("/").pop() ?? rel;
  if (SPDX_EXTS.has(extname(rel)) && !LEGACY_NO_SPDX.has(base)) {
    if (!content.includes("SPDX-License-Identifier: MIT")) {
      errors.push(`${rel}: missing SPDX-License-Identifier: MIT`);
    }
  }
  if (privateIp.test(content)) errors.push(`${rel}: contains private RFC1918 IPv4 address`);
  if (localPath.test(content)) errors.push(`${rel}: contains local host filesystem path`);
  for (const pattern of secretPatterns) {
    if (pattern.re.test(content)) errors.push(`${rel}: contains ${pattern.label}`);
  }
}

if (errors.length > 0) {
  console.error(`security:check FAILED (${errors.length} issue(s)):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(`security:check OK (${files.length} tracked files scanned: SPDX, hygiene, secrets)`);
