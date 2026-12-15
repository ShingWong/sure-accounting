// SPDX-License-Identifier: MIT
// Isolated SEA smoke test: runs the packaged binary from a temp cwd outside
// the checkout with private cache/data dirs, proving COA catalog assets,
// accounts/GnuCash API/UI paths, and the packaged `coa` CLI work standalone.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binary =
  process.argv.includes("--binary")
    ? resolve(process.argv[process.argv.indexOf("--binary") + 1])
    : resolve(ROOT, "dist", process.platform === "win32" ? "sure-accounting.exe" : "sure-accounting");
if (!existsSync(binary)) {
  console.error(`smoke:sea FAILED — packaged binary not found at ${binary}`);
  process.exit(1);
}

function isolatedEnv(work) {
  const cache = join(work, "cache");
  const data = join(work, "data");
  mkdirSync(cache, { recursive: true });
  mkdirSync(data, { recursive: true });
  const env = {
    ...process.env,
    SURE_ACCOUNTING_DATA_DIR: data,
    SURE_ACCOUNTING_DB_ENGINE: "sqlite",
    XDG_CACHE_HOME: cache,
    ...(process.platform === "win32" ? { LOCALAPPDATA: cache } : {}),
  };
  delete env.SURE_ACCOUNTING_COA_DIR;
  delete env.SURE_STORE_CONTRACTS;
  delete env.SURE_APP_UI_DIR;
  return env;
}

function waitForUrl(child, timeoutMs = 20000) {
  return new Promise((resolveUrl, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      reject(new Error(`SEA server did not print a UI URL within ${timeoutMs}ms:\n${output}`));
    }, timeoutMs);
    const onData = (chunk) => {
      output += String(chunk);
      const match = /^UI on (http:\/\/\S+)/m.exec(output);
      if (match) {
        clearTimeout(timer);
        resolveUrl(match[1].replace(/\/$/, ""));
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`SEA server exited ${String(code)} before publishing a URL:\n${output}`));
    });
  });
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((done) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      done();
    }, 4000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
  });
}

const work = mkdtempSync(join(tmpdir(), "sure-accounting-sea-smoke-"));
let child;
try {
  const env = isolatedEnv(work);
  const db = join(work, "smoke.db");
  child = spawn(binary, ["serve", "--db", db, "--port", "0", "--no-open"], {
    cwd: work,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = await waitForUrl(child);

  let cookie = "";
  async function call(path, options = {}) {
    const headers = { origin: base, ...(options.headers ?? {}) };
    if (cookie) headers.cookie = cookie;
    const response = await fetch(base + path, {
      method: options.method ?? "GET",
      headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
    });
    const setCookies = response.headers.getSetCookie?.() ?? [];
    for (const line of setCookies) {
      const pair = line.split(";")[0];
      const at = pair.indexOf("=");
      if (at > 0) {
        const name = pair.slice(0, at);
        const value = pair.slice(at + 1);
        if (name === "sure_accounting_session") {
          cookie = cookie.replace(/sure_accounting_session=[^;]*/g, "").replace(/^;\s*/, "");
          cookie = `${cookie ? `${cookie}; ` : ""}${name}=${value}`;
        } else if (name === "sure_accounting_csrf") {
          const rest = cookie
            .split(";")
            .map((item) => item.trim())
            .filter((item) => item && !item.startsWith("sure_accounting_csrf="));
          rest.push(`${name}=${value}`);
          cookie = rest.join("; ");
        }
      }
    }
    return response;
  }

  const sessionResponse = await call("/api/session");
  if (!sessionResponse.ok) throw new Error(`GET /api/session -> ${sessionResponse.status}`);
  const sessionBody = await sessionResponse.json();
  const csrf = sessionBody.data.csrfToken;
  if (!csrf) throw new Error("GET /api/session did not return a CSRF token");

  const coaResponse = await call("/api/coa");
  if (!coaResponse.ok) throw new Error(`GET /api/coa -> ${coaResponse.status}`);
  const coaBody = await coaResponse.json();
  if ((coaBody.data?.templates?.length ?? 0) !== 7) {
    throw new Error(`GET /api/coa returned ${String(coaBody.data?.templates?.length)} templates (expected 7)`);
  }

  const applyResponse = await call("/api/coa/apply", {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify({ templateId: "us-small-business-gaap" }),
  });
  if (!applyResponse.ok) throw new Error(`POST /api/coa/apply -> ${applyResponse.status} ${await applyResponse.text()}`);
  const applyBody = await applyResponse.json();
  if ((applyBody.data?.accounts?.length ?? 0) < 10) {
    throw new Error("POST /api/coa/apply returned too few accounts");
  }

  const accountsResponse = await call("/api/accounts?includeArchived=true");
  if (!accountsResponse.ok) throw new Error(`GET /api/accounts -> ${accountsResponse.status}`);
  const accountsBody = await accountsResponse.json();
  if (!accountsBody.data?.accounts?.some((account) => account.name === "Business Checking")) {
    throw new Error("GET /api/accounts missing applied COA account");
  }

  const rootResponse = await call("/");
  const html = await rootResponse.text();
  if (!rootResponse.ok || !html.includes("sure-accounting")) throw new Error("GET / UI failed");
  const appResponse = await call("/app.js");
  if (!appResponse.ok || (await appResponse.arrayBuffer()).byteLength < 1000) {
    throw new Error("GET /app.js UI path failed");
  }

  const exportResponse = await call("/api/gnucash/export?format=xml");
  if (!exportResponse.ok) throw new Error(`GET /api/gnucash/export -> ${exportResponse.status}`);
  const exportedXml = await exportResponse.text();
  if (!exportedXml.includes("gnc-v2")) throw new Error("GnuCash export did not return XML");

  const importResponse = await call("/api/gnucash/import", {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "x-csrf-token": csrf,
      "x-gnucash-format": "xml",
      "x-gnucash-filename": "smoke.gnucash",
      "x-gnucash-dry-run": "true",
    },
    body: exportedXml,
  });
  if (!importResponse.ok) throw new Error(`POST /api/gnucash/import -> ${importResponse.status} ${await importResponse.text()}`);
  const importBody = await importResponse.json();
  if (!importBody.data || importBody.data.dryRun !== true) throw new Error("GnuCash import dry-run failed");
  if (Object.prototype.hasOwnProperty.call(importBody.data, "path")) {
    throw new Error("GnuCash import response leaked temporary path");
  }

  const cliHuman = spawnSync(binary, ["coa", "list"], { cwd: work, env, encoding: "utf8", timeout: 20000 });
  if (cliHuman.status !== 0 || !cliHuman.stdout.includes("7 COA templates")) {
    throw new Error(`packaged coa list failed: ${cliHuman.stderr}${cliHuman.stdout}`);
  }
  const cliAgent = spawnSync(
    binary,
    ["--agent", JSON.stringify({ command: "coa.list" })],
    { cwd: work, env, encoding: "utf8", timeout: 20000 },
  );
  if (cliAgent.status !== 0) {
    throw new Error(`packaged --agent coa.list failed: ${cliAgent.stderr}${cliAgent.stdout}`);
  }
  const agentBody = JSON.parse(cliAgent.stdout.trim());
  if (agentBody.ok !== true || agentBody.data.templates.length !== 7) {
    throw new Error("packaged --agent coa.list returned an invalid envelope");
  }

  console.log(
    "smoke:sea PASS — isolated COA GET/apply, accounts, UI assets, GnuCash export/import dry-run, packaged coa CLI (human + --agent)",
  );
} catch (error) {
  console.error(`smoke:sea FAILED — ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await stop(child).catch(() => undefined);
  rmSync(work, { recursive: true, force: true });
}
