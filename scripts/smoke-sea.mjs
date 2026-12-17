// SPDX-License-Identifier: MIT
// Isolated SEA smoke test: runs the packaged binary from a temp cwd outside
// the checkout with private cache/data dirs, proving COA catalog assets,
// accounts/GnuCash API/UI paths, and the packaged `coa` CLI work standalone.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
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
  child = spawn(binary, ["serve", "--db", db, "--port", "0", "--no-open", "--subledgers", "--advanced-gl", "--ai"], {
    cwd: work,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = await waitForUrl(child);

  function rawHttp(path, method = "GET") {
    const target = new URL(base);
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path,
          method,
          headers: { host: target.host, origin: base },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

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

  // Phase 6B SEA subledger smoke: customer -> invoice -> approve -> post -> aging report.
  const customerResponse = await call("/api/customers", {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify({ name: "SEA Smoke Customer", email: "sea-smoke@example.test" }),
  });
  if (!customerResponse.ok) throw new Error(`POST /api/customers -> ${customerResponse.status} ${await customerResponse.text()}`);
  const customerBody = await customerResponse.json();
  const seaCustomerId = customerBody.data?.customer?.id;
  if (!seaCustomerId) throw new Error("POST /api/customers returned no customer id");
  const seaInvoiceResponse = await call("/api/invoices", {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify({
      docType: "invoice",
      number: "SEA-INV-1",
      contactId: seaCustomerId,
      issueDate: "2026-06-01",
      dueDate: "2026-07-01",
      currencyId: "USD",
      lines: [{ account: "4020", description: "SEA service", amount: "25.00" }],
    }),
  });
  if (!seaInvoiceResponse.ok) throw new Error(`POST /api/invoices -> ${seaInvoiceResponse.status} ${await seaInvoiceResponse.text()}`);
  const seaInvoiceBody = await seaInvoiceResponse.json();
  const seaInvoiceId = seaInvoiceBody.data?.invoice?.id;
  if (!seaInvoiceId) throw new Error("POST /api/invoices returned no invoice id");
  const seaApprove = await call(`/api/invoices/${seaInvoiceId}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: "{}",
  });
  if (!seaApprove.ok) throw new Error(`POST /api/invoices/:id/approve -> ${seaApprove.status} ${await seaApprove.text()}`);
  const seaPost = await call(`/api/invoices/${seaInvoiceId}/post`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: "{}",
  });
  if (!seaPost.ok) throw new Error(`POST /api/invoices/:id/post -> ${seaPost.status} ${await seaPost.text()}`);
  const seaPosted = await seaPost.json();
  if (seaPosted.data?.invoice?.status !== "posted") throw new Error("SEA subledger invoice did not post");
  const seaAgingResponse = await call("/api/reports/ar-aging?asOf=2026-12-31&currency=USD&format=json");
  if (!seaAgingResponse.ok) throw new Error(`GET /api/reports/ar-aging -> ${seaAgingResponse.status} ${await seaAgingResponse.text()}`);
  const seaAging = await seaAgingResponse.json();
  if (
    seaAging.data?.reportType !== "ar-aging" ||
    seaAging.data?.guardStatus !== "passed" ||
    !(seaAging.data?.rows?.length > 0)
  ) {
    throw new Error("SEA subledger ar-aging report was invalid");
  }

  const reportsMetaResponse = await call("/api/reports");
  if (!reportsMetaResponse.ok) throw new Error(`GET /api/reports -> ${reportsMetaResponse.status} ${await reportsMetaResponse.text()}`);
  const reportsMeta = await reportsMetaResponse.json();
  if (!reportsMeta.data?.reports?.some((entry) => entry.type === "trial-balance")) {
    throw new Error("GET /api/reports did not list trial-balance");
  }
  if (reportsMeta.data.defaultCurrency !== "USD") {
    throw new Error(`GET /api/reports returned defaultCurrency ${String(reportsMeta.data.defaultCurrency)}`);
  }
  const reportJsonResponse = await call("/api/reports/trial-balance?format=json&asOf=2026-12-31&currency=USD");
  if (!reportJsonResponse.ok) throw new Error(`GET /api/reports/trial-balance -> ${reportJsonResponse.status} ${await reportJsonResponse.text()}`);
  const reportApi = await reportJsonResponse.json();
  if (
    reportApi.ok !== true ||
    reportApi.data?.reportType !== "trial-balance" ||
    reportApi.data?.guardStatus !== "passed"
  ) {
    throw new Error("GET /api/reports/trial-balance returned an invalid report envelope");
  }
  const reportHtmlResponse = await call("/api/reports/trial-balance?format=html&download=1&asOf=2026-12-31&currency=USD");
  if (!reportHtmlResponse.ok) throw new Error(`GET /api/reports/trial-balance?format=html -> ${reportHtmlResponse.status}`);
  const reportHtmlText = await reportHtmlResponse.text();
  if (!reportHtmlText.startsWith("<!doctype html>") || !reportHtmlText.includes("@page")) {
    throw new Error("GET /api/reports HTML output is not a standalone sure-document");
  }
  if (!(reportHtmlResponse.headers.get("content-security-policy") ?? "").includes("sandbox")) {
    throw new Error("GET /api/reports HTML output missing sandbox CSP header");
  }

  const rootResponse = await call("/");
  const html = await rootResponse.text();
  if (!rootResponse.ok || !html.includes("sure-accounting")) throw new Error("GET / UI failed");
  const appResponse = await call("/app.js");
  if (!appResponse.ok || (await appResponse.arrayBuffer()).byteLength < 1000) {
    throw new Error("GET /app.js UI path failed");
  }
  const uiCsp = rootResponse.headers.get("content-security-policy") ?? "";
  if (!uiCsp.includes("style-src 'self';") || uiCsp.includes("unsafe-inline")) {
    throw new Error(`app shell CSP is not strict style-src 'self': ${uiCsp}`);
  }
  for (const shellPath of ["/index.html", "/INDEX.HTML", "/Index.html", "//", "/./", "/./index.html"]) {
    const shell = await rawHttp(shellPath);
    const csp = String(shell.headers["content-security-policy"] ?? "");
    if (
      shell.status !== 200 ||
      !csp.includes("style-src 'self';") ||
      csp.includes("unsafe-inline") ||
      !csp.includes("frame-ancestors 'none'") ||
      shell.headers["x-frame-options"] !== "DENY" ||
      shell.headers["x-content-type-options"] !== "nosniff" ||
      shell.headers["referrer-policy"] !== "no-referrer" ||
      !shell.body.includes("sure-accounting")
    ) {
      throw new Error(`packaged shell path ${shellPath} bypassed strict security headers (status ${shell.status})`);
    }
  }
  for (const headPath of ["/", "/index.html", "/INDEX.HTML"]) {
    const head = await rawHttp(headPath, "HEAD");
    const csp = String(head.headers["content-security-policy"] ?? "");
    if (
      head.status !== 200 ||
      !csp.includes("style-src 'self';") ||
      head.headers["x-frame-options"] !== "DENY" ||
      head.body !== ""
    ) {
      throw new Error(`packaged HEAD ${headPath} missing strict security headers or returned a body`);
    }
  }
  const malformedSlash = await rawHttp("//%zz");
  if (malformedSlash.status !== 400) {
    throw new Error(`packaged malformed protocol-relative path returned ${malformedSlash.status}, expected 400`);
  }
  for (const asset of ["/skins/classic.css", "/skins/macos.css", "/skins/windows.css", "/skins/linux.css"]) {
    const skin = await call(asset);
    const skinText = await skin.text();
    if (!skin.ok || !skinText.includes("SPDX-License-Identifier: MIT") || skinText.includes("@layer")) {
      throw new Error(`packaged skin asset ${asset} missing or layered (status ${skin.status})`);
    }
    if (skin.headers.get("x-content-type-options") !== "nosniff" || skin.headers.get("referrer-policy") !== "no-referrer") {
      throw new Error(`packaged skin asset ${asset} missing nosniff/referrer hardening`);
    }
  }
  if (appResponse.headers.get("x-content-type-options") !== "nosniff" || appResponse.headers.get("referrer-policy") !== "no-referrer") {
    throw new Error("packaged /app.js missing nosniff/referrer hardening");
  }
  for (const themeName of ["nord", "positronic", "forest", "dracula", "dark", "vision-system", "vision-atkinson"]) {
    const theme = await call(`/themes/${themeName}.css`);
    const themeText = await theme.text();
    if (!theme.ok || !themeText.includes("@layer sure.tokens, sure.components, sure.mobile;")) {
      throw new Error(`packaged theme asset /themes/${themeName}.css missing (status ${theme.status})`);
    }
    if (theme.headers.get("x-content-type-options") !== "nosniff" || theme.headers.get("referrer-policy") !== "no-referrer") {
      throw new Error(`packaged theme asset /themes/${themeName}.css missing nosniff/referrer hardening`);
    }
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

  // Phase 6A: packaged `report` export (sure-document HTML + exact JSON).
  const reportHtmlPath = join(work, "packaged-trial-balance.html");
  const cliReport = spawnSync(
    binary,
    [
      "report",
      "trial-balance",
      "--db",
      db,
      "--currency",
      "USD",
      "--format",
      "html",
      "--out",
      reportHtmlPath,
    ],
    { cwd: work, env, encoding: "utf8", timeout: 30000 },
  );
  if (cliReport.status !== 0) {
    throw new Error(`packaged report trial-balance failed: ${cliReport.stderr}${cliReport.stdout}`);
  }
  const reportHtml = readFileSync(reportHtmlPath, "utf8");
  if (!reportHtml.includes("@page") || !reportHtml.includes("Trial Balance")) {
    throw new Error("packaged report HTML is missing the point-accurate @page document");
  }
  const reportJsonPath = join(work, "packaged-income-statement.json");
  const agentReport = spawnSync(
    binary,
    [
      "--agent",
      JSON.stringify({
        command: "report",
        args: {
          db,
          type: "income-statement",
          currency: "USD",
          from: "2026-01-01",
          to: "2026-12-31",
          format: "json",
          out: reportJsonPath,
        },
      }),
    ],
    { cwd: work, env, encoding: "utf8", timeout: 30000 },
  );
  if (agentReport.status !== 0) {
    throw new Error(`packaged --agent report failed: ${agentReport.stderr}${agentReport.stdout}`);
  }
  const agentReportBody = JSON.parse(agentReport.stdout.trim());
  if (
    agentReportBody.ok !== true ||
    agentReportBody.command !== "report" ||
    agentReportBody.data.guardStatus !== "passed"
  ) {
    throw new Error("packaged --agent report returned an invalid envelope");
  }
  const reportJson = JSON.parse(readFileSync(reportJsonPath, "utf8"));
  if (reportJson.guardStatus !== "passed" || reportJson.reportType !== "income-statement") {
    throw new Error("packaged report JSON output was invalid");
  }

  console.log(
    "smoke:sea PASS — isolated COA GET/apply, accounts, subledger customer/invoice/post/ar-aging, report HTTP API (JSON/HTML + CSP sandbox), UI assets + strict CSP + skins/themes assets, GnuCash export/import dry-run, packaged coa + report CLI (human + --agent, @page HTML/JSON)",
  );
} catch (error) {
  console.error(`smoke:sea FAILED — ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await stop(child).catch(() => undefined);
  rmSync(work, { recursive: true, force: true });
}
