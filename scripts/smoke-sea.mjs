// SPDX-License-Identifier: MIT
// Isolated SEA smoke test: runs the packaged binary from a temp cwd outside
// the checkout with private cache/data dirs, proving COA catalog assets,
// accounts/GnuCash API/UI paths, and the packaged `coa` CLI work standalone.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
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
    SURE_ACCOUNTING_PII_KEY: randomBytes(32).toString("hex"),
    XDG_CACHE_HOME: cache,
    ...(process.platform === "win32" ? { LOCALAPPDATA: cache } : {}),
  };
  delete env.SURE_ACCOUNTING_PII_OLD_KEYS;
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

  const healthResponse = await call("/api/health");
  if (!healthResponse.ok) throw new Error(`GET /api/health -> ${healthResponse.status}`);
  const healthBody = await healthResponse.json();
  if (healthBody.ok !== true || healthBody.service !== "sure-accounting") {
    throw new Error("GET /api/health returned an invalid envelope");
  }

  const sessionResponse = await call("/api/session");
  if (!sessionResponse.ok) throw new Error(`GET /api/session -> ${sessionResponse.status}`);
  const sessionBody = await sessionResponse.json();
  const csrf = sessionBody.data.csrfToken;
  if (!csrf) throw new Error("GET /api/session did not return a CSRF token");
  const initialBuildFlags = sessionBody.data.buildFlags;
  if (
    !initialBuildFlags ||
    typeof initialBuildFlags.inventory !== "boolean" ||
    typeof initialBuildFlags.payroll !== "boolean" ||
    typeof initialBuildFlags.projects !== "boolean" ||
    typeof initialBuildFlags.enterpriseDemo !== "boolean"
  ) {
    throw new Error("GET /api/session did not expose boolean buildFlags");
  }
  const optionalEnterprise =
    initialBuildFlags.inventory &&
    initialBuildFlags.payroll &&
    initialBuildFlags.projects &&
    initialBuildFlags.enterpriseDemo;
  if (optionalEnterprise) {
    const initialModules = sessionBody.data.companyModules;
    if (
      !initialModules ||
      initialModules.inventory !== false ||
      initialModules.payroll !== false ||
      initialModules.projects !== false ||
      initialModules.selfEmployedTax !== false
    ) {
      throw new Error("production default company must start with all optional modules disabled");
    }
    if ((sessionBody.data.companies ?? []).some((company) => company.isDemo === true)) {
      throw new Error("demo companies must not be auto-seeded on startup");
    }
  }

  const coaResponse = await call("/api/coa");
  if (!coaResponse.ok) throw new Error(`GET /api/coa -> ${coaResponse.status}`);
  const coaBody = await coaResponse.json();
  if ((coaBody.data?.templates?.length ?? 0) !== 9) {
    throw new Error(`GET /api/coa returned ${String(coaBody.data?.templates?.length)} templates (expected 9)`);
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

  if (optionalEnterprise) {
    const mech = { "x-company-id": "example-la-mechanical" };
    const jsonPost = (headers, body) => ({
      method: "POST",
      headers: { ...headers, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify(body),
    });

    const demoCreate = await call("/api/demo/create", jsonPost({}, {}));
    if (!demoCreate.ok) throw new Error(`POST /api/demo/create -> ${demoCreate.status}`);
    const demoCreateBody = await demoCreate.json();
    const suite = demoCreateBody.data;
    if (
      demoCreateBody.ok !== true ||
      suite?.isDemo !== true ||
      suite?.seeded !== true ||
      suite?.status?.seeded !== true ||
      (suite?.status?.companies?.length ?? 0) !== 4 ||
      (suite?.companies?.length ?? 0) !== 4
    ) {
      throw new Error("POST /api/demo/create did not seed the 4-company LA suite");
    }
    if (suite.clerk && (typeof suite.clerk.password !== "string" || suite.clerk.password.length < 12)) {
      throw new Error("POST /api/demo/create returned an invalid one-time clerk credential");
    }
    const demoStatusResponse = await call("/api/demo/status");
    if (!demoStatusResponse.ok) throw new Error(`GET /api/demo/status -> ${demoStatusResponse.status}`);
    const demoStatusBody = await demoStatusResponse.json();
    if (
      demoStatusBody.data?.status?.companyStatus !== "demo" ||
      (demoStatusBody.data?.status?.companies?.length ?? 0) !== 4
    ) {
      throw new Error("GET /api/demo/status did not report the seeded 4-company suite");
    }

    const mechSessionResponse = await call("/api/session", { headers: mech });
    if (!mechSessionResponse.ok) throw new Error(`GET /api/session (mechanical) -> ${mechSessionResponse.status}`);
    const mechSession = await mechSessionResponse.json();
    const mechModules = mechSession.data?.companyModules;
    if (
      mechSession.data?.buildFlags?.enterpriseDemo !== true ||
      mechModules?.inventory !== true ||
      mechModules?.payroll !== true ||
      mechModules?.projects !== true ||
      mechModules?.selfEmployedTax !== false
    ) {
      throw new Error("GET /api/session (mechanical) returned incorrect buildFlags/companyModules");
    }

    const itemsResponse = await call("/api/inventory/items", { headers: mech });
    if (!itemsResponse.ok) throw new Error(`GET /api/inventory/items -> ${itemsResponse.status}`);
    const itemsBody = await itemsResponse.json();
    if ((itemsBody.data?.items?.length ?? 0) < 3) throw new Error("inventory items endpoint returned too few items");
    const locationsResponse = await call("/api/inventory/locations", { headers: mech });
    if (!locationsResponse.ok) throw new Error(`GET /api/inventory/locations -> ${locationsResponse.status}`);
    const locationsBody = await locationsResponse.json();
    if ((locationsBody.data?.locations?.length ?? 0) < 3) {
      throw new Error("inventory locations endpoint returned too few locations");
    }
    const serialsResponse = await call("/api/inventory/serials", { headers: mech });
    if (!serialsResponse.ok) throw new Error(`GET /api/inventory/serials -> ${serialsResponse.status}`);
    const serialsBody = await serialsResponse.json();
    if ((serialsBody.data?.serials?.length ?? 0) < 4) {
      throw new Error("inventory serials endpoint returned too few serials");
    }

    const employeesResponse = await call("/api/payroll/employees", { headers: mech });
    if (!employeesResponse.ok) throw new Error(`GET /api/payroll/employees -> ${employeesResponse.status}`);
    const employeesBody = await employeesResponse.json();
    if (employeesBody.data?.employees?.length !== 40) {
      throw new Error("payroll employees endpoint did not return the 40 mechanical W-2 employees");
    }
    const runsResponse = await call("/api/payroll/runs", { headers: mech });
    if (!runsResponse.ok) throw new Error(`GET /api/payroll/runs -> ${runsResponse.status}`);
    const runsBody = await runsResponse.json();
    const runs = runsBody.data?.runs ?? [];
    const postedRun = runs.find((run) => run.accountingStatus === "posted");
    if (runs.length !== 4 || !postedRun || !runs.some((run) => run.accountingStatus === "draft")) {
      throw new Error("payroll runs endpoint did not return 3 posted + 1 draft run");
    }

    const proposalsResponse = await call("/api/projects/proposals", { headers: mech });
    if (!proposalsResponse.ok) throw new Error(`GET /api/projects/proposals -> ${proposalsResponse.status}`);
    const proposalsBody = await proposalsResponse.json();
    const proposals = proposalsBody.data?.proposals ?? [];
    const wonProposal = proposals.find((proposal) => proposal.proposalNumber === "GCM-P-2026-003");
    if (proposals.length !== 4 || !wonProposal || wonProposal.status !== "won") {
      throw new Error("projects proposals endpoint did not return the won GCM-P-2026-003 proposal");
    }
    const quoteResponse = await call(
      `/api/projects/proposals/${encodeURIComponent(wonProposal.id)}/document?format=html`,
      { headers: mech },
    );
    if (!quoteResponse.ok) throw new Error(`GET proposal quote document -> ${quoteResponse.status}`);
    const quoteHtml = await quoteResponse.text();
    if (
      !/text\/html/.test(quoteResponse.headers.get("content-type") ?? "") ||
      !quoteHtml.includes("Authorized signature") ||
      !quoteHtml.includes("Gulf Coast Mechanical Systems LLC")
    ) {
      throw new Error("proposal quote document did not render branded quote HTML");
    }
    const convertResponse = await call(
      `/api/projects/proposals/${encodeURIComponent(wonProposal.id)}/convert-invoice`,
      jsonPost(mech, {
        includeProposalLines: true,
        includeUnbilledTime: true,
        includeUnbilledExpenses: true,
        issueInventory: true,
        accrueCommissions: true,
      }),
    );
    if (!convertResponse.ok) throw new Error(`POST proposal convert-invoice -> ${convertResponse.status}`);
    const convertBody = await convertResponse.json();
    const converted = convertBody.data;
    if (
      convertBody.ok !== true ||
      converted?.proposal?.status !== "billed" ||
      converted?.invoice?.status !== "draft" ||
      !converted?.inventoryIssue ||
      (converted?.commissions?.length ?? 0) < 2 ||
      (converted?.timeEntriesBilled?.length ?? 0) < 2 ||
      (converted?.expensesBilled?.length ?? 0) < 1
    ) {
      throw new Error("proposal convert-invoice did not atomically create draft invoice, issue, commissions and T&E billing");
    }
    const timeResponse = await call("/api/projects/time-entries", { headers: mech });
    if (!timeResponse.ok) throw new Error(`GET /api/projects/time-entries -> ${timeResponse.status}`);
    const timeBody = await timeResponse.json();
    if ((timeBody.data?.timeEntries?.length ?? 0) < 2) {
      throw new Error("projects time entries endpoint returned too few entries");
    }
    const commissionsResponse = await call("/api/projects/commissions", { headers: mech });
    if (!commissionsResponse.ok) throw new Error(`GET /api/projects/commissions -> ${commissionsResponse.status}`);
    const commissionsBody = await commissionsResponse.json();
    if ((commissionsBody.data?.commissions?.length ?? 0) < 4) {
      throw new Error("projects commissions endpoint returned too few commissions");
    }

    const invReportResponse = await call("/api/reports/inventory-valuation?format=json", { headers: mech });
    if (!invReportResponse.ok) throw new Error(`GET inventory-valuation report -> ${invReportResponse.status}`);
    const invReport = await invReportResponse.json();
    if (invReport.data?.reportType !== "inventory-valuation") {
      throw new Error("inventory-valuation report returned an invalid envelope");
    }
    const projectReportResponse = await call("/api/reports/project-profitability?format=json", { headers: mech });
    if (!projectReportResponse.ok) throw new Error(`GET project-profitability report -> ${projectReportResponse.status}`);
    const projectReport = await projectReportResponse.json();
    if (projectReport.data?.reportType !== "project-profitability") {
      throw new Error("project-profitability report returned an invalid envelope");
    }
    const portfolioResponse = await call("/api/portfolio");
    if (!portfolioResponse.ok) throw new Error(`GET /api/portfolio -> ${portfolioResponse.status}`);
    const portfolioBody = await portfolioResponse.json();
    const demoPortfolio = (portfolioBody.data?.companies ?? []).filter((company) => company.isDemo === true);
    const mechanicalPortfolio = demoPortfolio.find((company) => company.companyId === "example-la-mechanical");
    if (
      demoPortfolio.length !== 4 ||
      !mechanicalPortfolio?.enabledModules?.inventory ||
      !mechanicalPortfolio?.enabledModules?.payroll ||
      !mechanicalPortfolio?.enabledModules?.projects ||
      !mechanicalPortfolio?.summary
    ) {
      throw new Error("GET /api/portfolio did not aggregate all 4 demo companies with mechanical module summaries");
    }

    const nachaResponse = await call(`/api/payroll/runs/${encodeURIComponent(postedRun.id)}/nacha`, {
      headers: mech,
    });
    if (!nachaResponse.ok) throw new Error(`GET payroll NACHA preview -> ${nachaResponse.status}`);
    const nachaText = await nachaResponse.text();
    if (
      !/text\/plain/.test(nachaResponse.headers.get("content-type") ?? "") ||
      !/no-store/.test(nachaResponse.headers.get("cache-control") ?? "") ||
      !(nachaResponse.headers.get("x-sure-payroll-nacha-mode") ?? "") ||
      !nachaText.includes("TEST/PREVIEW") ||
      nachaText.split("\n").length < 5
    ) {
      throw new Error("payroll NACHA preview response failed preview/header validation");
    }
  }

  const cliHuman = spawnSync(binary, ["coa", "list"], { cwd: work, env, encoding: "utf8", timeout: 20000 });
  if (cliHuman.status !== 0 || !cliHuman.stdout.includes("9 COA templates")) {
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
  if (agentBody.ok !== true || agentBody.data.templates.length !== 9) {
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
    "smoke:sea PASS — isolated health, COA GET/apply, accounts, subledger customer/invoice/post/ar-aging, report HTTP API (JSON/HTML + CSP sandbox), UI assets + strict CSP + skins/themes assets, GnuCash export/import dry-run, packaged coa + report CLI (human + --agent, @page HTML/JSON)" +
      (optionalEnterprise
        ? ", Flag-ON LA demo suite + session buildFlags/companyModules + inventory/payroll/projects endpoints + proposal quote/convert + reports/portfolio + NACHA preview"
        : ""),
  );
} catch (error) {
  console.error(`smoke:sea FAILED — ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await stop(child).catch(() => undefined);
  rmSync(work, { recursive: true, force: true });
}
