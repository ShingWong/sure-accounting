// SPDX-License-Identifier: MIT
// Basic Phase 1 documentation, SPDX license header, and local-link verification gate.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IGNORE_DIRS = new Set([".git", "node_modules", "dist", ".positronic", "__pycache__"]);
const SPDX_EXTS = new Set([".md", ".ts", ".mjs", ".js", ".yml", ".yaml"]);
const IGNORE_FILES = new Set([".minio.env"]);

function ignoredFile(entry) {
  return (
    IGNORE_FILES.has(entry) ||
    entry.startsWith(".env") ||
    entry.startsWith(".DS_Store") ||
    /\.(db|sqlite|sqlite3)(-wal|-shm)?$/.test(entry) ||
    /\.tgz$/.test(entry)
  );
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    if (ignoredFile(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const files = walk(ROOT);
const errors = [];

for (const file of files) {
  const rel = file.slice(ROOT.length + 1);
  const ext = extname(file);
  const content = readFileSync(file, "utf8");

  if (SPDX_EXTS.has(ext)) {
    const firstLines = content.split("\n").slice(0, 3).join("\n");
    if (!firstLines.includes("SPDX-License-Identifier: MIT")) {
      errors.push(`${rel}: missing SPDX-License-Identifier: MIT header`);
    }
  }

  // Guard against accidental private IPv4 literals or local host paths in tracked files.
  if (/(^|[^\d.])(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})([^\d.]|$)/.test(content)) {
    errors.push(`${rel}: contains private RFC1918 IPv4 address (use env var instead)`);
  }
  if (/\/usr\/local\/devel\/|\/home\/[a-z0-9_-]+\//i.test(content)) {
    errors.push(`${rel}: contains local host filesystem path`);
  }

  if (ext === ".md") {
    const linkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g;
    let match;
    while ((match = linkRe.exec(content)) !== null) {
      const target = match[1].trim();
      if (/^(https?:|mailto:)/.test(target) || target.length === 0) continue;
      const targetPath = resolve(dirname(file), target);
      try {
        statSync(targetPath);
      } catch {
        errors.push(`${rel}: broken relative link -> ${target}`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`verify:docs FAILED (${errors.length} issue(s)):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`verify:docs OK (${files.length} files checked: SPDX, hygiene, relative links)`);
