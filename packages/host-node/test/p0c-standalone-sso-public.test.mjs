// SPDX-License-Identifier: MIT
// Stage P0c contracts: Ed25519 delegated SSO, strict/standard live checks,
// signed push revocation outbox, host-owned SQL public-route middleware and
// generic StandaloneVerticalHost.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createHash,
  createPrivateKey,
  randomBytes,
  sign as cryptoSign,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateTotp } from "@shing.wong/sure-state";
import {
  AccountingError,
  SsoKeyRing,
  consumeSsoJti,
  createAccountingAuth,
  createAccountingStore,
  deliverSsoRevocationBatch,
  generateSsoKeyPair,
  initCoreBook,
  loadVerticalRegistry,
  openDriver,
  pruneSsoReplayCache,
  pruneExpiredPublicGuards,
  redactPublicPayload,
  startStandaloneVerticalHost,
} from "../dist/index.js";
import { startAccountingServer } from "../dist/server.js";
import { validateVerticalManifest } from "@shing.wong/sure-accounting-model/plugin";
import { withEngine } from "./engine-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const UI_DIR = resolve(REPO_ROOT, "ui", "dist");
const HAS_DUMMY = (await import("../dist/generated/vertical-registry.js")).REGISTERED_VERTICAL_IDS.includes("dummy");

if (!process.env.SURE_ACCOUNTING_MFA_KEY) {
  process.env.SURE_ACCOUNTING_MFA_KEY = randomBytes(32).toString("hex");
}

function tempDir(t, prefix = "sure-accounting-p0c-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function expectErrorCode(code) {
  return (error) => error instanceof AccountingError && error.code === code;
}

async function countRows(driver, table, where = "", params = []) {
  let index = 0;
  const boundWhere = driver.engineName === "postgres" ? where.replace(/\?/g, () => `$${++index}`) : where;
  const rows = await driver.query(
    `SELECT COUNT(*) AS n FROM ${table}${boundWhere ? ` WHERE ${boundWhere}` : ""}`,
    params,
  );
  return Number(rows[0]?.n ?? 0);
}

async function httpJson(url, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  let body = options.rawBody;
  if (options.body !== undefined) {
    if (typeof options.body === "string") body = options.body;
    else {
      if (!Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
      body = JSON.stringify(options.body);
    }
  }
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return {
    status: response.status,
    headers: response.headers,
    setCookies: response.headers.getSetCookie?.() ?? [],
    body: parsed,
    text,
  };
}

function makeHostClient(base) {
  const jar = {};
  async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = { origin: base, ...(options.headers ?? {}) };
    const cookie = Object.entries(jar)
      .filter(([key]) => key !== "csrf")
      .map(([key, value]) => `${key}=${value}`)
      .join("; ");
    if (cookie) headers.cookie = cookie;
    if (method !== "GET" && !options.noCsrf) {
      headers["x-csrf-token"] = jar.sure_accounting_csrf ?? "";
      if (options.body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
    }
    const response = await fetch(base + path, {
      method,
      headers,
      ...(options.body !== undefined && method !== "GET" ? { body: JSON.stringify(options.body) } : {}),
    });
    for (const line of response.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) jar[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, headers: response.headers, body, text, setCookies: response.headers.getSetCookie?.() ?? [] };
  }
  async function login(email, password) {
    await request("/api/session");
    return request("/api/auth/login", { method: "POST", body: { email, password } });
  }
  async function enableMfa() {
    const enroll = await request("/api/mfa/enroll", { method: "POST", body: {} });
    assert.equal(enroll.status, 200, enroll.text);
    const code = generateTotp(enroll.body.data.secret, { time: Date.now() });
    const confirmed = await request("/api/mfa/confirm", { method: "POST", body: { code } });
    assert.equal(confirmed.status, 200, confirmed.text);
  }
  return { request, login, enableMfa, jar };
}

function makeStandaloneClient(base, cookie, csrfToken) {
  return async function request(path, options = {}) {
    const method = options.method ?? "GET";
    const headers = {
      origin: base.replace(/\/$/, ""),
      cookie: options.cookie ?? cookie,
      ...(options.headers ?? {}),
    };
    if (method !== "GET" && csrfToken) headers["x-csrf-token"] = options.csrfToken ?? csrfToken;
    if (options.body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
    return httpJson(base.replace(/\/$/, "") + path, {
      method,
      headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
      ...(options.rawBody !== undefined ? { rawBody: options.rawBody } : {}),
    });
  };
}

function manualJws(entry, claims, headerOverrides = {}) {
  const header = { alg: "EdDSA", typ: "sure-sso+jwt", kid: entry.kid, ...headerOverrides };
  const headPart = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const payloadPart = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const input = `${headPart}.${payloadPart}`;
  const signature = cryptoSign(null, Buffer.from(input, "utf8"), createPrivateKey(entry.privateKeyPem)).toString("base64url");
  return `${input}.${signature}`;
}

function makeClaims(nowSec, overrides = {}) {
  return {
    iss: "https://issuer.test",
    aud: "dummy-aud",
    sub: "user-1",
    companyId: "co-1",
    verticalId: "dummy",
    roles: ["dummy_admin"],
    scopes: { branch_id: ["B1"] },
    roleScopes: { dummy_admin: { branch_id: ["B1"] } },
    portalOnly: false,
    mfaVerified: true,
    mfaVerifiedAt: nowSec,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + 30,
    jti: `jti-${randomBytes(8).toString("hex")}`,
    ...overrides,
  };
}

function publicManifest() {
  return validateVerticalManifest({
    compatibility: {
      manifestVersion: 1,
      minHostApiVersion: "1.0.0",
      maxHostApiVersion: "1.9.9",
      requiredCapabilities: ["ledger.post", "ledger.read", "audit.append"],
      optionalCapabilities: ["vault.seal", "documents.render"],
    },
    id: "pubv",
    packageName: "@example/pubv",
    version: "1.0.0",
    commitSha: "abcdef1",
    sourceUrl: "https://example.invalid/pubv",
    license: "MIT",
    schemaVersion: 1,
    displayName: "Public Test Vertical",
    tablePrefix: "pubv_",
    requiredCoreModules: ["auth"],
    tables: [
      {
        name: "pubv_items",
        module: "pubv",
        description: "Public test table",
        columns: [
          { name: "id", type: "text", primaryKey: true },
          { name: "company_id", type: "text" },
        ],
      },
    ],
    rbac: {
      actions: ["pubv:read"],
      roles: [
        {
          id: "pubv_reader",
          audience: "internal",
          actions: ["pubv:read"],
          unscopedInternal: true,
          sodPairs: [],
          mfaStepUpActions: [],
        },
      ],
      userScopeFields: [],
    },
    routes: {
      apiPrefix: "/api/v/pubv",
      publicPrefix: "/public/pubv",
      publicRoutes: [
        {
          method: "POST",
          path: "/ping",
          maxBodyBytes: 1024,
          contentTypes: ["application/json"],
          rateLimit: { max: 3, windowMs: 60_000 },
          antiSpam: true,
        },
      ],
    },
    reports: [],
    coaTemplates: [],
    createRoutes: () => ({}),
    createPublicRoutes: () => ({
      "POST /ping": async (req) => {
        await req.audit?.({
          eventType: "pubv.ping",
          summary: { ...(req.body ?? {}), path: req.path },
        });
        return { status: 200, data: { pong: true } };
      },
    }),
  });
}

test("P0c SSO Ed25519 keyring, claim/TTL/skew/MFA validation and SQL replay cache across engines", async (t) => {
  const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);
  const active = generateSsoKeyPair("key_active_1", {
    activatedAt: new Date(nowMs - 3_600_000).toISOString(),
  });
  const future = generateSsoKeyPair("key_future_1", {
    activatedAt: new Date(nowMs + 60_000).toISOString(),
  });
  const retired = generateSsoKeyPair("key_retired_1", {
    activatedAt: new Date(nowMs - 3_600_000).toISOString(),
    retiredAt: new Date(nowMs - 60_000).toISOString(),
  });
  const keyring = new SsoKeyRing([active.entry, future.entry, retired.entry], {
    clockSkewSeconds: 30,
    now: () => nowMs,
  });
  const verifyOptions = {
    expectedIss: "https://issuer.test",
    expectedAud: "dummy-aud",
    expectedVerticalId: "dummy",
    expectedCompanyId: "co-1",
    now: new Date(nowMs),
  };
  const validToken = keyring.signAssertion(makeClaims(nowSec));
  const verified = keyring.verifyAssertion(validToken, verifyOptions);
  assert.equal(verified.sub, "user-1");
  assert.deepEqual(verified.roles, ["dummy_admin"]);
  assert.deepEqual(verified.scopes.branch_id, ["B1"]);

  // Key activation/retirement/unknown/tamper matrix.
  const futureToken = manualJws(future.entry, makeClaims(nowSec));
  assert.throws(() => keyring.verifyAssertion(futureToken, verifyOptions), expectErrorCode("E_AUTH_DENIED"));
  const retiredToken = manualJws(retired.entry, makeClaims(nowSec));
  assert.throws(() => keyring.verifyAssertion(retiredToken, verifyOptions), expectErrorCode("E_AUTH_DENIED"));
  const unknownKidToken = manualJws(active.entry, makeClaims(nowSec), { kid: "unknown_kid" });
  assert.throws(() => keyring.verifyAssertion(unknownKidToken, verifyOptions), expectErrorCode("E_AUTH_DENIED"));
  const parts = validToken.split(".");
  const tamperedPayload = Buffer.from(parts[1], "base64url").toString("utf8").replace("user-1", "user-2");
  const tamperedClaimToken = `${parts[0]}.${Buffer.from(tamperedPayload).toString("base64url")}.${parts[2]}`;
  assert.throws(() => keyring.verifyAssertion(tamperedClaimToken, verifyOptions), expectErrorCode("E_AUTH_DENIED"));
  const firstSigChar = parts[2][0] === "A" ? "B" : "A";
  const badSig = `${parts[0]}.${parts[1]}.${firstSigChar}${parts[2].slice(1)}`;
  assert.throws(() => keyring.verifyAssertion(badSig, verifyOptions), expectErrorCode("E_AUTH_DENIED"));

  // TTL, skew, nbf and exact match invariants.
  const tooLong = keyring.signAssertion(makeClaims(nowSec, { exp: nowSec + 61 }));
  assert.throws(() => keyring.verifyAssertion(tooLong, verifyOptions), expectErrorCode("E_AUTH_DENIED"));
  const expired = keyring.signAssertion(makeClaims(nowSec, { iat: nowSec - 100, nbf: nowSec - 100, exp: nowSec - 70 }));
  assert.throws(() => keyring.verifyAssertion(expired, verifyOptions), expectErrorCode("E_AUTH_DENIED"));
  const withinSkew = keyring.signAssertion(makeClaims(nowSec, { iat: nowSec - 50, nbf: nowSec - 50, exp: nowSec - 20 }));
  assert.equal(keyring.verifyAssertion(withinSkew, verifyOptions).sub, "user-1");
  const futureNbf = keyring.signAssertion(makeClaims(nowSec, { iat: nowSec + 40, nbf: nowSec + 40, exp: nowSec + 50 }));
  assert.throws(() => keyring.verifyAssertion(futureNbf, verifyOptions), expectErrorCode("E_AUTH_DENIED"));
  for (const override of [
    { expectedIss: "https://wrong.test" },
    { expectedAud: "wrong-aud" },
    { expectedVerticalId: "other" },
    { expectedCompanyId: "other-co" },
  ]) {
    assert.throws(
      () => keyring.verifyAssertion(validToken, { ...verifyOptions, ...override }),
      expectErrorCode("E_AUTH_DENIED"),
    );
  }

  // MFA freshness.
  const staleToken = keyring.signAssertion(
    makeClaims(nowSec, { mfaVerifiedAt: nowSec - 901, exp: nowSec + 30 }),
  );
  assert.throws(
    () => keyring.verifyAssertion(staleToken, { ...verifyOptions, requireMfa: true, mfaMaxAgeSeconds: 900 }),
    expectErrorCode("E_MFA_REQUIRED"),
  );
  assert.equal(
    keyring.verifyAssertion(validToken, { ...verifyOptions, requireMfa: true, mfaMaxAgeSeconds: 900 }).mfaVerified,
    true,
  );
  const noMfaToken = keyring.signAssertion(makeClaims(nowSec, { mfaVerified: false, mfaVerifiedAt: null }));
  assert.throws(
    () => keyring.verifyAssertion(noMfaToken, { ...verifyOptions, requireMfa: true }),
    expectErrorCode("E_MFA_REQUIRED"),
  );

  // SQL replay prevention across SQLite, Turso and PostgreSQL.
  for (const engine of ["sqlite", "turso", "postgres"]) {
    await withEngine(engine, t, async (driver) => {
      if (!driver) return;
      const { applySchema } = await import("../dist/index.js");
      await applySchema(driver, { modules: ["auth"] });
      const jti = `replay-${engine}-${randomBytes(6).toString("hex")}`;
      const expiresAt = new Date(nowMs + 60_000).toISOString();
      await consumeSsoJti(driver, {
        jti,
        issuer: "https://issuer.test",
        audience: "dummy-aud",
        expiresAt,
        now: new Date(nowMs),
      });
      await assert.rejects(
        () =>
          consumeSsoJti(driver, {
            jti,
            issuer: "https://issuer.test",
            audience: "dummy-aud",
            expiresAt,
            now: new Date(nowMs),
          }),
        expectErrorCode("E_AUTH_DENIED"),
      );
      const pruned = await pruneSsoReplayCache(driver, new Date(nowMs + 120_000));
      assert.ok(pruned >= 1);
      const placeholder = driver.engineName === "postgres" ? "$1" : "?";
      const rows = await driver.query(`SELECT jti FROM sso_replay_cache WHERE jti = ${placeholder}`, [jti]);
      assert.equal(rows.length, 0);
    });
  }
});

test("P0c public-route middleware guards, SQL rate/nonce, headers and PII redaction across SQLite/Turso/PostgreSQL", async (t) => {
  for (const engine of ["sqlite", "turso", "postgres"]) {
    await withEngine(engine, t, async (driver) => {
      if (!driver) return;
      const key = generateSsoKeyPair("key_pub_01", {
        activatedAt: new Date(Date.now() - 60_000).toISOString(),
      });
      const manifest = publicManifest();
      const host = await startStandaloneVerticalHost({
        manifest,
        driver,
        port: 0,
        host: "127.0.0.1",
        trustProxy: true,
        publicRouteAllowedOrigins: ["https://allowed.example"],
        sso: {
          keyring: [key.entry],
          issuer: "https://host.test",
          audience: "pubv",
          serviceToken: "unused-service-token",
        },
        log: () => undefined,
      });
      try {
        const base = host.url.replace(/\/$/, "");
        const nowMs = Date.now();
        let ipCounter = 0;
        const uniqueIp = () => `203.0.113.${++ipCounter % 250}`;
        const postPing = async (body, headers = {}) => {
          const nonce = randomBytes(16).toString("hex");
          const ip = headers["x-forwarded-for"] ?? uniqueIp();
          return httpJson(`${base}/public/pubv/ping`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": ip,
              "x-idempotency-nonce": nonce,
              ...headers,
            },
            body: { nonce, ...body },
          });
        };

        const undeclared = await httpJson(`${base}/public/pubv/nope`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": uniqueIp() },
          body: { nonce: randomBytes(16).toString("hex") },
        });
        assert.equal(undeclared.status, 404);
        assert.equal(undeclared.body.code, "E_NOT_FOUND");
        const wrongMethod = await httpJson(`${base}/public/pubv/ping`, {
          headers: { "x-forwarded-for": uniqueIp() },
        });
        assert.equal(wrongMethod.status, 404);
        assert.equal(wrongMethod.body.code, "E_NOT_FOUND");
        const wrongType = await httpJson(`${base}/public/pubv/ping`, {
          method: "POST",
          headers: { "content-type": "text/plain", "x-forwarded-for": uniqueIp() },
          rawBody: "hello",
        });
        assert.equal(wrongType.status, 415);
        assert.equal(wrongType.body.code, "E_CLI_ARGS");
        const oversized = await httpJson(`${base}/public/pubv/ping`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": uniqueIp() },
          body: { nonce: randomBytes(16).toString("hex"), payload: "x".repeat(2000) },
        });
        assert.equal(oversized.status, 413);
        assert.equal(oversized.body.code, "E_CLI_ARGS");

        const honeypot = await postPing({ _hp: "bot" }, { "x-forwarded-for": uniqueIp() });
        assert.equal(honeypot.status, 400);
        assert.equal(honeypot.body.code, "E_CLI_ARGS");
        const missingNonce = await httpJson(`${base}/public/pubv/ping`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": uniqueIp() },
          body: { hello: "world" },
        });
        assert.equal(missingNonce.status, 400);
        assert.equal(missingNonce.body.code, "E_CLI_ARGS");

        const duplicateNonce = randomBytes(16).toString("hex");
        const firstNonce = await httpJson(`${base}/public/pubv/ping`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": uniqueIp(),
            "x-idempotency-nonce": duplicateNonce,
          },
          body: { nonce: duplicateNonce },
        });
        assert.equal(firstNonce.status, 200, firstNonce.text);
        const replayNonce = await httpJson(`${base}/public/pubv/ping`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": uniqueIp(),
            "x-idempotency-nonce": duplicateNonce,
          },
          body: { nonce: duplicateNonce },
        });
        assert.equal(replayNonce.status, 409);
        assert.equal(replayNonce.body.code, "E_CONFLICT");

        const pii = await postPing(
          {
            email: "alice@example.test",
            phone: "+1 555-123-4567",
            ssn: "123-45-6789",
            routingNumber: "021000021",
            accountNumber: "123456789012",
            message: "Contact alice@example.test or 555-123-4567",
            notes: "private note",
            cardNumber: "4111 1111 1111 1111",
          },
          { "x-forwarded-for": uniqueIp() },
        );
        assert.equal(pii.status, 200, pii.text);
        assert.equal(pii.body.data?.pong ?? pii.body.pong, true);
        const auditRows = await driver.query(
          `SELECT summary_json FROM audit_events WHERE event_type = 'pubv.ping' ORDER BY created_at DESC`,
        );
        assert.ok(auditRows.length >= 1);
        const auditText = auditRows
          .map((row) =>
            typeof row.summary_json === "string"
              ? row.summary_json
              : JSON.stringify(row.summary_json ?? ""),
          )
          .join("\n");
        for (const raw of [
          "alice@example.test",
          "555-123-4567",
          "123-45-6789",
          "021000021",
          "123456789012",
          "private note",
          "4111 1111 1111 1111",
        ]) {
          assert.equal(auditText.includes(raw), false, `audit leaked ${raw}`);
        }
        assert.match(auditText, /REDACTED/);
        const directRedact = redactPublicPayload({
          email: "bob@example.test",
          nested: { text: "SSN 123-45-6789 phone 555-123-4567 card 4111111111111111" },
        });
        const directText = JSON.stringify(directRedact);
        for (const raw of ["bob@example.test", "123-45-6789", "555-123-4567", "4111111111111111"]) {
          assert.equal(directText.includes(raw), false, `direct redaction leaked ${raw}`);
        }

        const security = await httpJson(`${base}/public/pubv/ping`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": uniqueIp(),
            "x-idempotency-nonce": randomBytes(16).toString("hex"),
            cookie: "sure_accounting_session=forged-cookie",
            origin: base,
          },
          body: { nonce: randomBytes(16).toString("hex") },
        });
        assert.equal(security.status, 200, security.text);
        assert.equal(security.headers.get("set-cookie"), null);
        assert.equal(security.headers.get("access-control-allow-origin"), null);
        assert.equal(security.headers.get("cache-control"), "no-store");
        assert.equal(security.headers.get("x-content-type-options"), "nosniff");
        assert.equal(security.headers.get("x-frame-options"), "DENY");
        assert.equal(security.headers.get("referrer-policy"), "no-referrer");
        assert.equal(
          security.headers.get("content-security-policy"),
          "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        );
        assert.equal(security.text.includes("forged-cookie"), false);
        const evilOrigin = await postPing({}, { origin: "https://evil.example", "x-forwarded-for": uniqueIp() });
        assert.equal(evilOrigin.status, 403);
        assert.equal(evilOrigin.headers.get("access-control-allow-origin"), null);
        const allowedOrigin = await postPing(
          {},
          { origin: "https://allowed.example", "x-forwarded-for": uniqueIp() },
        );
        assert.equal(allowedOrigin.status, 200, allowedOrigin.text);
        assert.equal(allowedOrigin.headers.get("access-control-allow-origin"), "https://allowed.example");

        const rateIp = uniqueIp();
        for (let index = 0; index < 3; index += 1) {
          const allowed = await postPing({}, { "x-forwarded-for": rateIp });
          assert.equal(allowed.status, 200, `rate request ${index + 1}: ${allowed.text}`);
        }
        const limited = await postPing({}, { "x-forwarded-for": rateIp });
        assert.equal(limited.status, 429);
        assert.equal(limited.body.code, "E_RATE_LIMITED");
        assert.ok(Number(limited.headers.get("retry-after")) >= 1);

        const pruned = await pruneExpiredPublicGuards(driver, new Date(nowMs + 20 * 60_000));
        assert.ok(pruned.rateLimits >= 1);
        assert.ok(pruned.nonces >= 1);
        const placeholder = driver.engineName === "postgres" ? "$1" : "?";
        const remaining = await driver.query(
          `SELECT COUNT(*) AS n FROM vertical_public_rate_limits WHERE vertical_id = ${placeholder}`,
          ["pubv"],
        );
        assert.equal(Number(remaining[0]?.n ?? -1), 0);
      } finally {
        await host.close();
      }
    });
  }
});

test("P0c Mode A host public-route wiring and headers", async (t) => {
  if (!HAS_DUMMY) return;
  const dir = tempDir(t);
  const dbPath = join(dir, "mode-a-public.db");
  const handle = await startAccountingServer({
    uiDir: UI_DIR,
    path: dbPath,
    modules: ["multi-company", "auth"],
    port: 0,
    noOpen: true,
    log: () => undefined,
  });
  t.after(() => handle.close());
  const base = handle.uiUrl.replace(/\/$/, "");
  const post = async (nonce, extra = {}) =>
    httpJson(`${base}/public/dummy/ping`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-idempotency-nonce": nonce,
        ...extra,
      },
      body: { nonce, email: "modea@example.test", message: "private" },
    });
  let last;
  for (let index = 0; index < 3; index += 1) {
    last = await post(randomBytes(16).toString("hex"));
    assert.equal(last.status, 200, last.text);
    assert.equal(last.body.data?.pong, true);
    assert.equal(last.headers.get("set-cookie"), null);
    assert.equal(last.headers.get("x-frame-options"), "DENY");
  }
  const limited = await post(randomBytes(16).toString("hex"));
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, "E_RATE_LIMITED");
  const driver = await openDriver({ engine: "sqlite", path: dbPath });
  try {
    const audits = await driver.query(
      `SELECT summary_json FROM audit_events WHERE event_type = 'dummy.public.ping' ORDER BY created_at DESC`,
    );
    assert.ok(audits.length >= 1);
    const text = audits
      .map((row) => (typeof row.summary_json === "string" ? row.summary_json : JSON.stringify(row.summary_json ?? "")))
      .join("\n");
    assert.equal(text.includes("modea@example.test"), false);
    assert.equal(text.includes("private"), false);
  } finally {
    await driver.close();
  }
});

test("P0c StandaloneVerticalHost SSO handoff, strict/standard live checks, push revocation retry and fallback", async (t) => {
  if (!HAS_DUMMY) return;
  const dir = tempDir(t);
  const hostDbPath = join(dir, "host.db");
  const standaloneDbPath = join(dir, "standalone.db");
  const companyId = "sso-co";
  const registry = await loadVerticalRegistry();
  const dummyManifest = registry.manifests.find((manifest) => manifest.id === "dummy");
  assert.ok(dummyManifest);

  const seedDriver = await openDriver({ engine: "sqlite", path: hostDbPath });
  const init = await initCoreBook(seedDriver, {
    companyId,
    legalName: "SSO Test Co",
    bookName: "SSO Test Book",
    baseCurrency: "USD",
    modules: ["multi-company", "auth", "subledgers", "advanced-gl"],
  });
  const seedStore = createAccountingStore(seedDriver);
  for (const account of [
    { code: "1000", name: "Operating Cash", accountType: "ASSET", normalBalance: "DEBIT" },
    { code: "4000", name: "Revenue", accountType: "INCOME", normalBalance: "CREDIT" },
  ]) {
    await seedStore.createAccount({
      companyId,
      bookId: init.bookId,
      commodityId: init.baseCurrencyId,
      ...account,
    });
  }
  const seedAuth = await createAccountingAuth({ driver: seedDriver });
  seedAuth.registerVerticalPolicy("dummy", dummyManifest.rbac);
  const owner = await seedAuth.bootstrapOwner({
    email: "owner-sso@example.test",
    password: "StrongPass1A",
    companyId,
  });
  const ownerId = owner.identity.id;
  await seedAuth.assignRole({
    companyId,
    userId: ownerId,
    role: "dummy_admin",
    verticalId: "dummy",
    actorId: ownerId,
  });
  const portalUsers = [];
  for (const label of ["portal1", "portal2", "portal3"]) {
    const email = `${label}-sso@example.test`;
    const user = await seedAuth.createUser(email, "StrongPass1A", label);
    const membership = await seedAuth.assignRole({
      companyId,
      userId: user.id,
      role: "dummy_portal",
      verticalId: "dummy",
      actorId: ownerId,
    });
    await seedDriver.execute(
      `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES (?, ?, ?, ?, 'dummy', 'branch_id', 'B1', ?, ?)`,
      [`scope-${label}`, membership.id, companyId, user.id, ownerId, "2026-01-01T00:00:00.000Z"],
    );
    portalUsers.push({ label, email, id: user.id, membershipId: membership.id });
  }
  const sp = await seedAuth.createServicePrincipal({
    companyId,
    name: "Standalone SSO Sidecar",
    allowedVerticalIds: ["dummy"],
    actorId: ownerId,
  });
  const spToken = `sa_sp_${sp.keyId}.${sp.secret}`;
  await seedDriver.execute(`UPDATE companies SET enabled_modules_json = ? WHERE id = ?`, [
    JSON.stringify({
      inventory: false,
      payroll: false,
      projects: false,
      selfEmployedTax: false,
      verticals: { dummy: true },
    }),
    companyId,
  ]);
  await seedDriver.close();

  const key = generateSsoKeyPair("p0c_key_01", {
    activatedAt: new Date(Date.now() - 120_000).toISOString(),
  });
  const keyring = new SsoKeyRing([key.entry], { clockSkewSeconds: 30 });
  const issuer = "https://sure-accounting.test";
  const audience = "dummy";
  const revocationTargets = [];
  const host = await startAccountingServer({
    uiDir: UI_DIR,
    path: hostDbPath,
    port: 0,
    noOpen: true,
    trustProxy: true,
    log: () => undefined,
    sso: {
      keyring,
      issuer,
      audience,
      mfaMaxAgeSeconds: 900,
      revocationTargets,
    },
  });
  const hostBase = host.uiUrl.replace(/\/$/, "");
  const standaloneNow = { current: Date.now() };
  const standalone = await startStandaloneVerticalHost({
    manifest: dummyManifest,
    engine: "sqlite",
    path: standaloneDbPath,
    host: "127.0.0.1",
    port: 0,
    bookId: init.bookId,
    now: () => new Date(standaloneNow.current),
    sso: {
      keyring,
      issuer,
      audience,
      ssoCheckUrl: `${hostBase}/api/auth/sso-check`,
      ssoRedeemUrl: `${hostBase}/api/auth/sso-redeem`,
      serviceToken: spToken,
      fallbackCheckIntervalMs: 30_000,
      mfaMaxAgeSeconds: 900,
    },
    accounting: { baseUrl: hostBase, serviceToken: spToken },
    log: () => undefined,
  });
  const standaloneBase = standalone.url.replace(/\/$/, "");
  revocationTargets.push({
    url: `${standaloneBase}/api/auth/sso-revoke`,
    companyId,
    verticalId: "dummy",
  });
  t.after(async () => {
    await standalone.close();
    await host.close();
  });

  const hostService = async (path, body, token = spToken) => {
    const response = await fetch(`${hostBase}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: response.status, body: parsed, text };
  };
  const sessionFromSetCookies = (setCookies) => {
    const session = setCookies.find((line) => line.startsWith("sure_vertical_session="));
    const csrf = setCookies.find((line) => line.startsWith("sure_vertical_csrf="));
    assert.ok(session, "standalone session cookie missing");
    assert.match(session, /HttpOnly/);
    assert.match(session, /SameSite=Lax/);
    assert.match(session, /Path=\//);
    assert.ok(csrf, "standalone csrf cookie missing");
    return {
      sessionCookie: session.split(";")[0],
      csrfCookie: csrf.split(";")[0],
      cookieHeader: `${session.split(";")[0]}; ${csrf.split(";")[0]}`,
    };
  };

  // Issue a browser handoff code; sso-code requires CSRF + active membership.
  const portalClient = makeHostClient(hostBase);
  assert.equal((await portalClient.login(portalUsers[0].email, "StrongPass1A")).status, 200);
  await portalClient.enableMfa();
  const wrongVertical = await portalClient.request("/api/auth/sso-code", {
    method: "POST",
    body: { verticalId: "otherv", audience, companyId },
  });
  assert.equal(wrongVertical.status, 403, wrongVertical.text);
  assert.equal(wrongVertical.body.code, "E_AUTH_DENIED");
  const wrongCompany = await portalClient.request("/api/auth/sso-code", {
    method: "POST",
    body: { verticalId: "dummy", audience, companyId: "missing-co" },
  });
  assert.equal(wrongCompany.status, 403, wrongCompany.text);
  const issued = await portalClient.request("/api/auth/sso-code", {
    method: "POST",
    body: { verticalId: "dummy", audience, companyId },
  });
  assert.equal(issued.status, 200, issued.text);
  const code = issued.body.data.code;
  assert.equal(typeof code, "string");
  assert.equal(issued.text.includes("assertion"), false);

  // Zero-URL-assertion enforcement.
  const getExchange = await httpJson(`${standaloneBase}/api/auth/sso-exchange?code=${encodeURIComponent(code)}`);
  assert.equal(getExchange.status, 400);
  assert.equal(getExchange.body.code, "E_CLI_ARGS");
  assert.equal(getExchange.headers.get("referrer-policy"), "no-referrer");
  assert.equal(getExchange.headers.get("cache-control"), "no-store");
  const queryPost = await httpJson(`${standaloneBase}/api/auth/sso-exchange?assertion=fake`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { code },
  });
  assert.equal(queryPost.status, 400);
  assert.equal(queryPost.body.code, "E_CLI_ARGS");

  const exchanged = await httpJson(`${standaloneBase}/api/auth/sso-exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { code },
  });
  assert.equal(exchanged.status, 200, exchanged.text);
  const portalCookies = sessionFromSetCookies(exchanged.setCookies);
  const portalCsrf = exchanged.body.csrfToken ?? exchanged.body.data?.csrfToken;
  assert.equal(typeof portalCsrf, "string");
  const portalStandalone = makeStandaloneClient(standaloneBase, portalCookies.cookieHeader, portalCsrf);

  // The exchange code is single-use at the backend endpoint.
  const redeemedAgain = await hostService("/api/auth/sso-redeem", { code, verticalId: "dummy" });
  assert.equal(redeemedAgain.status, 401);
  assert.equal(redeemedAgain.body.code, "E_AUTH_DENIED");

  // Audit never stores the raw code or assertion.
  const auditDriver = await openDriver({ engine: "sqlite", path: hostDbPath });
  try {
    const issuedAudit = await auditDriver.query(
      `SELECT summary_json FROM audit_events WHERE event_type = 'sso.code_issued' ORDER BY created_at DESC LIMIT 1`,
    );
    assert.ok(issuedAudit[0]);
    const summary = String(issuedAudit[0].summary_json ?? "");
    assert.equal(summary.includes(code), false);
    assert.equal(summary.includes("eyJ"), false);
  } finally {
    await auditDriver.close();
  }

  // Session, license, legal HTML and shell are standalone-only and leak no fs paths.
  const sessionInfo = await httpJson(`${standaloneBase}/api/session`, {
    headers: { cookie: portalCookies.cookieHeader },
  });
  assert.equal(sessionInfo.status, 200);
  const sessionData = sessionInfo.body.data ?? sessionInfo.body;
  assert.equal(sessionData.authenticated, true);
  assert.equal(sessionData.verticalId, "dummy");
  assert.deepEqual(sessionData.roles, ["dummy_portal"]);
  assert.deepEqual(sessionData.scopes.branch_id, ["B1"]);
  assert.equal(sessionData.portalOnly, true);
  assert.equal("accounts" in sessionData, false);
  assert.equal("transactions" in sessionData, false);

  const licenseResponse = await httpJson(`${standaloneBase}/api/license`);
  assert.equal(licenseResponse.status, 200);
  const licenseData = licenseResponse.body.data ?? licenseResponse.body;
  assert.equal(licenseData.vertical.id, "dummy");
  assert.equal(licenseData.host.license, "MIT");
  assert.equal(licenseData.hasCopyleft, true);
  assert.ok(licenseData.agplSection13.correspondingSourceUrl);
  const legalResponse = await httpJson(`${standaloneBase}/legal/license`);
  assert.equal(legalResponse.status, 200);
  assert.match(legalResponse.text, /AGPL|Corresponding Source/);
  assert.match(legalResponse.text, /MIT/);
  assert.equal(legalResponse.text.includes(dir), false);
  assert.match(legalResponse.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  const shellResponse = await httpJson(`${standaloneBase}/`);
  assert.equal(shellResponse.status, 200);
  assert.match(shellResponse.text, /href="\/legal\/license"/);
  assert.equal(shellResponse.text.includes(dir), false);
  assert.match(shellResponse.headers.get("content-security-policy") ?? "", /default-src 'none'/);

  // Standard GET route works locally and enforces route action + F2 branch scope.
  const portalGet = await portalStandalone("/api/v/dummy/widgets?branch_id=B1");
  assert.equal(portalGet.status, 200, portalGet.text);
  assert.deepEqual(portalGet.body.data.widgets, []);
  const portalWrongBranch = await portalStandalone("/api/v/dummy/widgets?branch_id=B2");
  assert.equal(portalWrongBranch.status, 403, portalWrongBranch.text);
  assert.equal(portalWrongBranch.body.code, "E_AUTH_DENIED");

  // F3 live sso-check: action, company, membership, F2 scope and MFA freshness.
  const checkRead = await hostService("/api/auth/sso-check", {
    sub: portalUsers[0].id,
    companyId,
    verticalId: "dummy",
    requestedAction: "dummy:widget:read",
    resourceScope: { branch_id: "B1" },
    mode: "strict",
  });
  assert.equal(checkRead.status, 200, checkRead.text);
  assert.equal(checkRead.body.data.allowed, true);
  assert.deepEqual(checkRead.body.data.roles, ["dummy_portal"]);
  assert.equal(checkRead.body.data.portalOnly, true);
  const checkWrongAction = await hostService("/api/auth/sso-check", {
    sub: portalUsers[0].id,
    companyId,
    verticalId: "dummy",
    requestedAction: "dummy:widget:write",
    resourceScope: { branch_id: "B1" },
    mode: "strict",
  });
  assert.equal(checkWrongAction.status, 200);
  assert.equal(checkWrongAction.body.data.allowed, false);
  assert.equal(checkWrongAction.body.data.code, "E_AUTH_DENIED");
  const checkWrongScope = await hostService("/api/auth/sso-check", {
    sub: portalUsers[0].id,
    companyId,
    verticalId: "dummy",
    requestedAction: "dummy:widget:read",
    resourceScope: { branch_id: "B2" },
    mode: "strict",
  });
  assert.equal(checkWrongScope.body.data.allowed, false);
  const checkStaleMfa = await hostService("/api/auth/sso-check", {
    sub: portalUsers[0].id,
    companyId,
    verticalId: "dummy",
    requestedAction: "dummy:widget:read",
    resourceScope: { branch_id: "B1" },
    requireMfa: true,
    mfaMaxAgeSeconds: 900,
    sessionMfaVerifiedAt: Math.floor(Date.now() / 1000) - 1000,
    mode: "strict",
  });
  assert.equal(checkStaleMfa.body.data.allowed, false);
  assert.equal(checkStaleMfa.body.data.code, "E_MFA_REQUIRED");
  const humanCheck = await portalClient.request("/api/auth/sso-check", {
    method: "POST",
    body: {
      sub: portalUsers[0].id,
      companyId,
      verticalId: "dummy",
      requestedAction: "dummy:widget:read",
      mode: "strict",
    },
  });
  assert.equal(humanCheck.status, 403, humanCheck.text);
  const wrongServiceCompany = await hostService("/api/auth/sso-check", {
    sub: portalUsers[0].id,
    companyId: "other-co",
    verticalId: "dummy",
    requestedAction: "dummy:widget:read",
    mode: "strict",
  });
  assert.equal(wrongServiceCompany.status, 403);
  assert.equal(wrongServiceCompany.body.code, "E_AUTH_DENIED");
  const deniedPortal = await portalStandalone("/api/v/dummy/widgets", {
    method: "POST",
    body: { branch_id: "B1", label: "denied" },
  });
  assert.equal(deniedPortal.status, 403, deniedPortal.text);

  // Browser-style admin strict mutation success + outbox delivery to host.
  const ownerClient = makeHostClient(hostBase);
  assert.equal((await ownerClient.login("owner-sso@example.test", "StrongPass1A")).status, 200);
  await ownerClient.enableMfa();
  const ownerIssued = await ownerClient.request("/api/auth/sso-code", {
    method: "POST",
    body: { verticalId: "dummy", audience, companyId },
  });
  assert.equal(ownerIssued.status, 200, ownerIssued.text);
  const ownerExchange = await httpJson(`${standaloneBase}/api/auth/sso-exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { code: ownerIssued.body.data.code },
  });
  assert.equal(ownerExchange.status, 200, ownerExchange.text);
  const ownerCookies = sessionFromSetCookies(ownerExchange.setCookies);
  const ownerCsrf = ownerExchange.body.csrfToken ?? ownerExchange.body.data?.csrfToken;
  const ownerStandalone = makeStandaloneClient(standaloneBase, ownerCookies.cookieHeader, ownerCsrf);
  const strictCreated = await ownerStandalone("/api/v/dummy/widgets", {
    method: "POST",
    body: {
      branch_id: "B1",
      label: "Strict Widget",
      sourceEventId: "strict-evt-1",
      idempotencyKey: "strict-idem-1",
      amount: "25",
    },
  });
  assert.equal(strictCreated.status, 201, strictCreated.text);
  assert.equal(strictCreated.body.data.widget.label, "Strict Widget");
  const outboxRows = await standalone.driver.query(
    `SELECT status, remote_tx_id FROM vertical_accounting_outbox WHERE idempotency_key = ?`,
    ["strict-idem-1"],
  );
  assert.equal(String(outboxRows[0]?.status), "posted");
  const hostCheckDriver = await openDriver({ engine: "sqlite", path: hostDbPath });
  try {
    assert.equal(
      await countRows(hostCheckDriver, "service_journal_postings", "idempotency_key = ?", ["strict-idem-1"]),
      1,
    );
  } finally {
    await hostCheckDriver.close();
  }

  // Stale MFA assertion: strict mutation fails closed with 401 E_MFA_REQUIRED.
  const nowSec = Math.floor(Date.now() / 1000);
  const staleAssertion = keyring.signAssertion(
    makeClaims(nowSec, {
      iss: issuer,
      aud: audience,
      sub: ownerId,
      companyId,
      verticalId: "dummy",
      roles: ["dummy_admin"],
      scopes: {},
      portalOnly: false,
      mfaVerified: true,
      mfaVerifiedAt: nowSec - 1000,
      iat: nowSec,
      nbf: nowSec,
      exp: nowSec + 30,
    }),
  );
  const staleExchange = await httpJson(`${standaloneBase}/api/auth/sso-exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { assertion: staleAssertion },
  });
  assert.equal(staleExchange.status, 200, staleExchange.text);
  const staleCookies = sessionFromSetCookies(staleExchange.setCookies);
  const staleCsrf = staleExchange.body.csrfToken ?? staleExchange.body.data?.csrfToken;
  const staleStandalone = makeStandaloneClient(standaloneBase, staleCookies.cookieHeader, staleCsrf);
  const staleMutation = await staleStandalone("/api/v/dummy/widgets", {
    method: "POST",
    body: {
      branch_id: "B1",
      label: "Stale MFA Widget",
      sourceEventId: "stale-evt-1",
      idempotencyKey: "stale-idem-1",
    },
  });
  assert.equal(staleMutation.status, 401, staleMutation.text);
  assert.equal(staleMutation.body.code, "E_MFA_REQUIRED");

  // Strict network partition/outage fails closed with 503 E_AUTH_UNAVAILABLE.
  const faultHost = await startStandaloneVerticalHost({
    manifest: dummyManifest,
    engine: "sqlite",
    path: join(dir, "standalone-fault.db"),
    host: "127.0.0.1",
    port: 0,
    bookId: init.bookId,
    sso: {
      keyring,
      issuer,
      audience,
      ssoCheckUrl: "http://127.0.0.1:1/api/auth/sso-check",
      ssoRedeemUrl: `${hostBase}/api/auth/sso-redeem`,
      serviceToken: spToken,
      mfaMaxAgeSeconds: 900,
    },
    log: () => undefined,
  });
  try {
    const faultBase = faultHost.url.replace(/\/$/, "");
    const freshSec = Math.floor(Date.now() / 1000);
    const freshAssertion = keyring.signAssertion(
      makeClaims(freshSec, {
        iss: issuer,
        aud: audience,
        sub: ownerId,
        companyId,
        verticalId: "dummy",
        roles: ["dummy_admin"],
        scopes: {},
        portalOnly: false,
        mfaVerified: true,
        mfaVerifiedAt: freshSec,
        iat: freshSec,
        nbf: freshSec,
        exp: freshSec + 30,
      }),
    );
    const faultExchange = await httpJson(`${faultBase}/api/auth/sso-exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { assertion: freshAssertion },
    });
    assert.equal(faultExchange.status, 200, faultExchange.text);
    const faultCookies = sessionFromSetCookies(faultExchange.setCookies);
    const faultCsrf = faultExchange.body.csrfToken ?? faultExchange.body.data?.csrfToken;
    const faultClient = makeStandaloneClient(faultBase, faultCookies.cookieHeader, faultCsrf);
    const outage = await faultClient("/api/v/dummy/widgets", {
      method: "POST",
      body: { branch_id: "B1", label: "Outage Widget", sourceEventId: "outage-evt", idempotencyKey: "outage-idem" },
    });
    assert.equal(outage.status, 503, outage.text);
    assert.equal(outage.body.code, "E_AUTH_UNAVAILABLE");
  } finally {
    await faultHost.close();
  }

  // Signed push revocation negative headers/replay matrix.
  const callbackNegativeBody = JSON.stringify({
    eventType: "role.revoked",
    companyId,
    userId: "no-such-user",
    verticalId: "dummy",
  });
  const unsigned = await httpJson(`${standaloneBase}/api/auth/sso-revoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    rawBody: callbackNegativeBody,
  });
  assert.equal(unsigned.status, 401);
  const signed = keyring.signCallback(callbackNegativeBody, { now: new Date() });
  const validHeaders = {
    "content-type": "application/json",
    "x-sure-sso-keyid": signed.keyId,
    "x-sure-sso-timestamp": signed.timestamp,
    "x-sure-sso-nonce": signed.nonce,
    "x-sure-sso-signature": signed.signature,
  };
  const tampered = await httpJson(`${standaloneBase}/api/auth/sso-revoke`, {
    method: "POST",
    headers: validHeaders,
    rawBody: `${callbackNegativeBody} `,
  });
  assert.equal(tampered.status, 401);
  const staleSigned = keyring.signCallback(callbackNegativeBody, {
    now: new Date(Date.now() - 60_000),
  });
  const staleCallback = await httpJson(`${standaloneBase}/api/auth/sso-revoke`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-sure-sso-keyid": staleSigned.keyId,
      "x-sure-sso-timestamp": staleSigned.timestamp,
      "x-sure-sso-nonce": staleSigned.nonce,
      "x-sure-sso-signature": staleSigned.signature,
    },
    rawBody: callbackNegativeBody,
  });
  assert.equal(staleCallback.status, 401);
  const callbackValid = await httpJson(`${standaloneBase}/api/auth/sso-revoke`, {
    method: "POST",
    headers: validHeaders,
    rawBody: callbackNegativeBody,
  });
  assert.equal(callbackValid.status, 200, callbackValid.text);
  const callbackReplay = await httpJson(`${standaloneBase}/api/auth/sso-revoke`, {
    method: "POST",
    headers: validHeaders,
    rawBody: callbackNegativeBody,
  });
  assert.equal(callbackReplay.status, 401);

  // Happy-path signed push on live role revocation invalidates the session.
  const ownerRolePatch = await ownerClient.request(`/api/roster/${encodeURIComponent(portalUsers[0].id)}/role`, {
    method: "PATCH",
    body: { roles: ["bookkeeper"] },
  });
  assert.equal(ownerRolePatch.status, 200, ownerRolePatch.text);
  const afterPush = await portalStandalone("/api/v/dummy/widgets?branch_id=B1");
  assert.equal(afterPush.status, 401, afterPush.text);
  assert.equal(afterPush.body.code, "E_AUTH_UNAUTHENTICATED");
  const checkRevoked = await hostService("/api/auth/sso-check", {
    sub: portalUsers[0].id,
    companyId,
    verticalId: "dummy",
    requestedAction: "dummy:widget:read",
    mode: "standard",
  });
  assert.equal(checkRevoked.status, 200);
  assert.equal(checkRevoked.body.data.allowed, false);
  assert.equal(checkRevoked.body.data.active, false);

  // Lost-callback retry via the durable outbox.
  const retryPortal = portalUsers[1];
  const retryClient = makeHostClient(hostBase);
  assert.equal((await retryClient.login(retryPortal.email, "StrongPass1A")).status, 200);
  const retryCode = await retryClient.request("/api/auth/sso-code", {
    method: "POST",
    body: { verticalId: "dummy", audience, companyId },
  });
  assert.equal(retryCode.status, 200, retryCode.text);
  const retryExchange = await httpJson(`${standaloneBase}/api/auth/sso-exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { code: retryCode.body.data.code },
  });
  assert.equal(retryExchange.status, 200, retryExchange.text);
  const retryCookies = sessionFromSetCookies(retryExchange.setCookies);
  const retryStandalone = makeStandaloneClient(
    standaloneBase,
    retryCookies.cookieHeader,
    retryExchange.body.csrfToken ?? retryExchange.body.data?.csrfToken,
  );
  assert.equal((await retryStandalone("/api/v/dummy/widgets?branch_id=B1")).status, 200);

  const adminDriver = await openDriver({ engine: "sqlite", path: hostDbPath });
  try {
    const queueAuth = await createAccountingAuth({
      driver: adminDriver,
      ssoRevocationTargets: revocationTargets,
    });
    queueAuth.registerVerticalPolicy("dummy", dummyManifest.rbac);
    await queueAuth.revokeRole({
      companyId,
      userId: retryPortal.id,
      role: "dummy_portal",
      actorId: ownerId,
    });
    const pendingRows = await adminDriver.query(
      `SELECT status, attempts FROM sso_revocation_outbox WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`,
      [retryPortal.id],
    );
    assert.equal(String(pendingRows[0]?.status), "pending");
    const failFetch = async () => new Response(JSON.stringify({ ok: false }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
    const failedBatch = await deliverSsoRevocationBatch(adminDriver, {
      workerId: "lost-callback-1",
      keyring,
      fetch: failFetch,
      maxAttempts: 5,
      baseBackoffMs: 1000,
      now: new Date(Date.now()),
    });
    assert.equal(failedBatch.length, 1);
    assert.equal(failedBatch[0].status, "failed");
    assert.equal(failedBatch[0].attempts, 1);
    const failedRows = await adminDriver.query(
      `SELECT status, attempts, next_attempt_at, lease_owner FROM sso_revocation_outbox WHERE id = ?`,
      [failedBatch[0].id],
    );
    assert.equal(String(failedRows[0]?.status), "failed");
    assert.equal(Number(failedRows[0]?.attempts), 1);
    assert.equal(failedRows[0]?.lease_owner, null);
    assert.ok(Date.parse(String(failedRows[0]?.next_attempt_at)) > Date.now() - 1000);
    assert.equal((await retryStandalone("/api/v/dummy/widgets?branch_id=B1")).status, 200);
    const deliveredBatch = await deliverSsoRevocationBatch(adminDriver, {
      workerId: "lost-callback-2",
      keyring,
      fetch: globalThis.fetch.bind(globalThis),
      maxAttempts: 5,
      baseBackoffMs: 1000,
      now: new Date(Date.now() + 5000),
    });
    assert.equal(deliveredBatch.length, 1);
    assert.equal(deliveredBatch[0].status, "delivered");
    const afterRetry = await retryStandalone("/api/v/dummy/widgets?branch_id=B1");
    assert.equal(afterRetry.status, 401, afterRetry.text);
    assert.equal(afterRetry.body.code, "E_AUTH_UNAUTHENTICATED");
  } finally {
    await adminDriver.close();
  }

  // Bounded fallback: dropped callback means live refresh revokes within interval.
  const fallbackPortal = portalUsers[2];
  const fallbackClient = makeHostClient(hostBase);
  assert.equal((await fallbackClient.login(fallbackPortal.email, "StrongPass1A")).status, 200);
  const fallbackCode = await fallbackClient.request("/api/auth/sso-code", {
    method: "POST",
    body: { verticalId: "dummy", audience, companyId },
  });
  assert.equal(fallbackCode.status, 200, fallbackCode.text);
  const fallbackExchange = await httpJson(`${standaloneBase}/api/auth/sso-exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: { code: fallbackCode.body.data.code },
  });
  assert.equal(fallbackExchange.status, 200, fallbackExchange.text);
  const fallbackCookies = sessionFromSetCookies(fallbackExchange.setCookies);
  const fallbackStandalone = makeStandaloneClient(
    standaloneBase,
    fallbackCookies.cookieHeader,
    fallbackExchange.body.csrfToken ?? fallbackExchange.body.data?.csrfToken,
  );
  assert.equal((await fallbackStandalone("/api/v/dummy/widgets?branch_id=B1")).status, 200);
  const fallbackAdminDriver = await openDriver({ engine: "sqlite", path: hostDbPath });
  try {
    const revokeAuth = await createAccountingAuth({ driver: fallbackAdminDriver });
    revokeAuth.registerVerticalPolicy("dummy", dummyManifest.rbac);
    await revokeAuth.revokeRole({
      companyId,
      userId: fallbackPortal.id,
      role: "dummy_portal",
      actorId: ownerId,
    });
  } finally {
    await fallbackAdminDriver.close();
  }
  standaloneNow.current += 31_000;
  const afterFallback = await fallbackStandalone("/api/v/dummy/widgets?branch_id=B1");
  assert.equal(afterFallback.status, 401, afterFallback.text);
  assert.equal(afterFallback.body.code, "E_AUTH_UNAUTHENTICATED");
  const fallbackSession = await httpJson(`${standaloneBase}/api/session`, {
    headers: { cookie: fallbackCookies.cookieHeader },
  });
  assert.equal((fallbackSession.body.data ?? fallbackSession.body).authenticated, false);
});

function rolevManifest() {
  return validateVerticalManifest({
    compatibility: {
      manifestVersion: 1,
      minHostApiVersion: "1.0.0",
      maxHostApiVersion: "1.9.9",
      requiredCapabilities: [],
      optionalCapabilities: [],
    },
    id: "rolev",
    packageName: "@example/rolev",
    version: "1.0.0",
    commitSha: "abcdef1",
    sourceUrl: "https://example.invalid/rolev",
    license: "MIT",
    schemaVersion: 1,
    displayName: "Role Scope Test",
    tablePrefix: "rolev_",
    requiredCoreModules: ["auth"],
    tables: [
      {
        name: "rolev_items",
        module: "rolev",
        description: "Role scope test table",
        columns: [
          { name: "id", type: "text", primaryKey: true },
          { name: "company_id", type: "text" },
        ],
      },
    ],
    rbac: {
      actions: ["rolev:read", "rolev:write"],
      roles: [
        {
          id: "rolev_writer",
          audience: "internal",
          actions: ["rolev:write"],
          unscopedInternal: false,
          sodPairs: [],
          mfaStepUpActions: [],
        },
        {
          id: "rolev_reader",
          audience: "internal",
          actions: ["rolev:read"],
          unscopedInternal: false,
          sodPairs: [],
          mfaStepUpActions: [],
        },
        {
          id: "rolev_admin",
          audience: "internal",
          actions: ["rolev:read", "rolev:write"],
          unscopedInternal: true,
          sodPairs: [],
          mfaStepUpActions: [],
        },
      ],
      userScopeFields: [{ key: "branch_id", label: "Branch", required: true }],
    },
    routes: { apiPrefix: "/api/v/rolev" },
    reports: [],
    coaTemplates: [],
    createRoutes: () => {
      const read = async (req) => ({
        status: 200,
        data: { checked: "read", branch: req.query?.branch_id ?? null },
      });
      const standardWrite = async (req) => ({
        status: 200,
        data: { checked: "standard-write", branch: req.query?.branch_id ?? null },
      });
      const strictWrite = async (req) => ({
        status: 200,
        data: { checked: "strict-write", branch: req.body?.branch_id ?? null },
      });
      const removeItem = async () => ({ status: 200, data: { deleted: true } });
      return {
        "GET /read-check": Object.assign(read, { ssoMode: "standard", action: "rolev:read" }),
        "GET /standard-write": Object.assign(standardWrite, { ssoMode: "standard", action: "rolev:write" }),
        "POST /strict-write": Object.assign(strictWrite, { ssoMode: "strict", action: "rolev:write" }),
        "DELETE /item": Object.assign(removeItem, { ssoMode: "standard", action: "rolev:write" }),
      };
    },
  });
}

function makePublicOnlyManifest(id) {
  const prefix = `${id}_`;
  return validateVerticalManifest({
    compatibility: {
      manifestVersion: 1,
      minHostApiVersion: "1.0.0",
      maxHostApiVersion: "1.9.9",
      requiredCapabilities: [],
      optionalCapabilities: [],
    },
    id,
    packageName: `@example/${id}`,
    version: "1.0.0",
    commitSha: "abcdef1",
    sourceUrl: `https://example.invalid/${id}`,
    license: "MIT",
    schemaVersion: 1,
    displayName: `Public ${id}`,
    tablePrefix: prefix,
    requiredCoreModules: ["auth"],
    tables: [
      {
        name: `${prefix}items`,
        module: id,
        description: "Public route test table",
        columns: [
          { name: "id", type: "text", primaryKey: true },
          { name: "company_id", type: "text" },
        ],
      },
    ],
    rbac: {
      actions: [`${id}:read`],
      roles: [
        {
          id: `${prefix}reader`,
          audience: "internal",
          actions: [`${id}:read`],
          unscopedInternal: true,
          sodPairs: [],
          mfaStepUpActions: [],
        },
      ],
      userScopeFields: [],
    },
    routes: {
      apiPrefix: `/api/v/${id}`,
      publicPrefix: `/public/${id}`,
      publicRoutes: [
        {
          method: "POST",
          path: "/ping",
          maxBodyBytes: 1024,
          contentTypes: ["application/json"],
          rateLimit: { max: 100, windowMs: 60_000 },
          antiSpam: true,
        },
      ],
    },
    reports: [],
    coaTemplates: [],
    createRoutes: () => ({}),
    createPublicRoutes: () => ({
      "POST /ping": async () => ({ status: 200, data: { pong: true } }),
    }),
  });
}

test("P0c REV-P0c-001/002/004: per-role F2 scopes, Flag-OFF unscoped internal, vertical enablement, logout CSRF/DELETE/session refresh and logout revocation", async (t) => {
  const dir = tempDir(t, "sure-accounting-p0c-rev-");
  const hostDbPath = join(dir, "host.db");
  const standaloneDbPath = join(dir, "standalone.db");
  const companyId = "rolev-co";
  const emailFor = (label) => `${label}@rolev.test`;

  const seedDriver = await openDriver({ engine: "sqlite", path: hostDbPath });
  await initCoreBook(seedDriver, {
    companyId,
    legalName: "Role Scope Co",
    bookName: "Role Scope Book",
    baseCurrency: "USD",
    modules: ["multi-company", "auth"],
  });
  const seedAuth = await createAccountingAuth({ driver: seedDriver });
  const insertMembership = async (userId, role, branch) => {
    const membershipId = `m-${role}-${randomBytes(4).toString("hex")}`;
    await seedDriver.execute(
      `INSERT INTO company_memberships (id, company_id, user_id, role, vertical_id, assigned_by, revoked_at, revoked_by, policy_json, version, created_at) VALUES (?, ?, ?, ?, 'rolev', 'seed', NULL, NULL, NULL, 1, '2026-01-01T00:00:00.000Z')`,
      [membershipId, companyId, userId, role],
    );
    if (branch !== null) {
      await seedDriver.execute(
        `INSERT INTO user_role_scopes (id, membership_id, company_id, user_id, vertical_id, scope_key, scope_value, created_by, created_at) VALUES (?, ?, ?, ?, 'rolev', 'branch_id', ?, 'seed', '2026-01-01T00:00:00.000Z')`,
        [`scope-${membershipId}`, membershipId, companyId, userId, branch],
      );
    }
    return membershipId;
  };
  const createHostUser = async (email, label) =>
    (await seedAuth.createUser(email, "StrongPass1A", label)).id;

  const multiId = await createHostUser(emailFor("multi"), "Multi Role");
  await insertMembership(multiId, "rolev_writer", "B1");
  await insertMembership(multiId, "rolev_reader", "B2");
  const adminId = await createHostUser(emailFor("admin"), "Unscoped Admin");
  await insertMembership(adminId, "rolev_admin", null);
  const logoutId = await createHostUser(emailFor("logout"), "Logout User");
  await insertMembership(logoutId, "rolev_reader", "B2");
  const fallbackId = await createHostUser(emailFor("fallback"), "Fallback User");
  const fallbackMembershipId = await insertMembership(fallbackId, "rolev_reader", "B2");
  const sp = await seedAuth.createServicePrincipal({
    companyId,
    name: "Rolev SSO Sidecar",
    allowedVerticalIds: ["rolev"],
  });
  const spToken = `sa_sp_${sp.keyId}.${sp.secret}`;
  const enabledJson = JSON.stringify({
    inventory: false,
    payroll: false,
    projects: false,
    selfEmployedTax: false,
    verticals: { rolev: true },
  });
  await seedDriver.execute(`UPDATE companies SET enabled_modules_json = ? WHERE id = ?`, [enabledJson, companyId]);
  await seedDriver.close();

  const key = generateSsoKeyPair("revp0c_key01", {
    activatedAt: new Date(Date.now() - 120_000).toISOString(),
  });
  const keyring = new SsoKeyRing([key.entry], { clockSkewSeconds: 30 });
  const issuer = "https://host-rolev.test";
  const audience = "rolev";
  const revocationTargets = [];
  const host = await startAccountingServer({
    uiDir: UI_DIR,
    path: hostDbPath,
    port: 0,
    noOpen: true,
    log: () => undefined,
    sso: {
      keyring,
      issuer,
      audience,
      mfaMaxAgeSeconds: 900,
      revocationTargets,
    },
  });
  const hostBase = host.uiUrl.replace(/\/$/, "");
  const standaloneNow = { current: Date.now() };
  const standalone = await startStandaloneVerticalHost({
    manifest: rolevManifest(),
    engine: "sqlite",
    path: standaloneDbPath,
    host: "127.0.0.1",
    port: 0,
    now: () => new Date(standaloneNow.current),
    sso: {
      keyring,
      issuer,
      audience,
      ssoCheckUrl: `${hostBase}/api/auth/sso-check`,
      ssoRedeemUrl: `${hostBase}/api/auth/sso-redeem`,
      serviceToken: spToken,
      fallbackCheckIntervalMs: 30_000,
      mfaMaxAgeSeconds: 900,
    },
    log: () => undefined,
  });
  const standaloneBase = standalone.url.replace(/\/$/, "");
  revocationTargets.push({
    url: `${standaloneBase}/api/auth/sso-revoke`,
    companyId,
    verticalId: "rolev",
  });
  t.after(async () => {
    await standalone.close();
    await host.close();
  });

  const hostService = async (path, body) => {
    const response = await fetch(`${hostBase}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${spToken}` },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: response.status, body: parsed, text };
  };
  const issueStandaloneSession = async (email) => {
    const hostClient = makeHostClient(hostBase);
    const login = await hostClient.login(email, "StrongPass1A");
    assert.equal(login.status, 200, login.text);
    const issued = await hostClient.request("/api/auth/sso-code", {
      method: "POST",
      body: { verticalId: "rolev", audience, companyId },
    });
    assert.equal(issued.status, 200, issued.text);
    const exchanged = await httpJson(`${standaloneBase}/api/auth/sso-exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { code: issued.body.data.code },
    });
    assert.equal(exchanged.status, 200, exchanged.text);
    const session = exchanged.setCookies.find((line) => line.startsWith("sure_vertical_session="));
    const csrfCookie = exchanged.setCookies.find((line) => line.startsWith("sure_vertical_csrf="));
    assert.ok(session);
    assert.ok(csrfCookie);
    const cookieHeader = `${session.split(";")[0]}; ${csrfCookie.split(";")[0]}`;
    const csrfToken = exchanged.body.csrfToken ?? exchanged.body.data?.csrfToken;
    return {
      hostClient,
      cookieHeader,
      csrfToken,
      client: makeStandaloneClient(standaloneBase, cookieHeader, csrfToken),
    };
  };

  // REV-P0c-001(a): multi-role user cannot use the read role's B2 scope to write.
  const multiSession = await issueStandaloneSession(emailFor("multi"));
  const standardB1 = await multiSession.client("/api/v/rolev/standard-write?branch_id=B1");
  assert.equal(standardB1.status, 200, standardB1.text);
  const standardB2 = await multiSession.client("/api/v/rolev/standard-write?branch_id=B2");
  assert.equal(standardB2.status, 403, standardB2.text);
  assert.equal(standardB2.body.code, "E_AUTH_DENIED");
  const strictB1 = await multiSession.client("/api/v/rolev/strict-write", {
    method: "POST",
    body: { branch_id: "B1" },
  });
  assert.equal(strictB1.status, 200, strictB1.text);
  const strictB2 = await multiSession.client("/api/v/rolev/strict-write", {
    method: "POST",
    body: { branch_id: "B2" },
  });
  assert.equal(strictB2.status, 403, strictB2.text);
  assert.equal(strictB2.body.code, "E_AUTH_DENIED");
  const multiCheck = await hostService("/api/auth/sso-check", {
    sub: multiId,
    companyId,
    verticalId: "rolev",
    requestedAction: "rolev:read",
    resourceScope: { branch_id: "B2" },
    mode: "standard",
  });
  assert.equal(multiCheck.status, 200, multiCheck.text);
  assert.equal(multiCheck.body.data.allowed, true);
  assert.deepEqual(multiCheck.body.data.roleScopes.rolev_writer.branch_id, ["B1"]);
  assert.deepEqual(multiCheck.body.data.roleScopes.rolev_reader.branch_id, ["B2"]);
  const multiHostWriteB2 = await hostService("/api/auth/sso-check", {
    sub: multiId,
    companyId,
    verticalId: "rolev",
    requestedAction: "rolev:write",
    resourceScope: { branch_id: "B2" },
    authorizingRoles: ["rolev_writer", "rolev_admin"],
    unscopedRoles: ["rolev_admin"],
    mode: "strict",
  });
  assert.equal(multiHostWriteB2.status, 200, multiHostWriteB2.text);
  assert.equal(multiHostWriteB2.body.data.allowed, false);
  assert.equal(multiHostWriteB2.body.data.code, "E_AUTH_DENIED");

  // REV-P0c-001(b): unscoped internal admin works in Flag-OFF strict mode with resourceScope present.
  const adminSession = await issueStandaloneSession(emailFor("admin"));
  const adminStrict = await adminSession.client("/api/v/rolev/strict-write", {
    method: "POST",
    body: { branch_id: "B1" },
  });
  assert.equal(adminStrict.status, 200, adminStrict.text);
  const adminCheck = await hostService("/api/auth/sso-check", {
    sub: adminId,
    companyId,
    verticalId: "rolev",
    requestedAction: "rolev:write",
    resourceScope: { branch_id: "B1" },
    authorizingRoles: ["rolev_writer", "rolev_admin"],
    unscopedRoles: ["rolev_admin"],
    mode: "strict",
  });
  assert.equal(adminCheck.status, 200, adminCheck.text);
  assert.equal(adminCheck.body.data.allowed, true);

  // REV-P0c-002: bodyless DELETE is allowed on standalone vertical routes.
  const deleteResponse = await adminSession.client("/api/v/rolev/item", { method: "DELETE" });
  assert.equal(deleteResponse.status, 200, deleteResponse.text);
  assert.equal(deleteResponse.body.data.deleted, true);

  // REV-P0c-002: standalone logout requires CSRF when a session exists.
  const badLogout = await httpJson(`${standaloneBase}/api/auth/logout`, {
    method: "POST",
    headers: { origin: standaloneBase, cookie: adminSession.cookieHeader },
  });
  assert.equal(badLogout.status, 403, badLogout.text);
  assert.equal(badLogout.body.code, "E_AUTH_DENIED");
  const stillActive = await adminSession.client("/api/session");
  assert.equal((stillActive.body.data ?? stillActive.body).authenticated, true);
  const goodLogout = await adminSession.client("/api/auth/logout", { method: "POST" });
  assert.equal(goodLogout.status, 200, goodLogout.text);
  const afterLogout = await adminSession.client("/api/session");
  assert.equal((afterLogout.body.data ?? afterLogout.body).authenticated, false);

  // REV-P0c-004: host POST /api/auth/logout propagates session.revoked via outbox.
  const logoutSession = await issueStandaloneSession(emailFor("logout"));
  assert.equal((await logoutSession.client("/api/v/rolev/read-check?branch_id=B2")).status, 200);
  const hostLogout = await logoutSession.hostClient.request("/api/auth/logout", {
    method: "POST",
    body: {},
  });
  assert.equal(hostLogout.status, 200, hostLogout.text);
  const revokedByLogout = await logoutSession.client("/api/v/rolev/read-check?branch_id=B2");
  assert.equal(revokedByLogout.status, 401, revokedByLogout.text);
  assert.equal(revokedByLogout.body.code, "E_AUTH_UNAUTHENTICATED");
  const outboxDriver = await openDriver({ engine: "sqlite", path: hostDbPath });
  try {
    const rows = await outboxDriver.query(
      `SELECT status, event_type FROM sso_revocation_outbox WHERE user_id = ? AND event_type = 'session.revoked' ORDER BY created_at DESC LIMIT 1`,
      [logoutId],
    );
    assert.ok(rows[0]);
    assert.equal(String(rows[0].status), "delivered");
  } finally {
    await outboxDriver.close();
  }

  // REV-P0c-002: GET /api/session refreshes live state after fallback interval.
  const fallbackSession = await issueStandaloneSession(emailFor("fallback"));
  assert.equal(
    (await fallbackSession.client("/api/v/rolev/read-check?branch_id=B2")).status,
    200,
  );
  const fallbackDriver = await openDriver({ engine: "sqlite", path: hostDbPath });
  try {
    await fallbackDriver.execute(
      `UPDATE company_memberships SET revoked_at = ? WHERE id = ?`,
      [new Date().toISOString(), fallbackMembershipId],
    );
  } finally {
    await fallbackDriver.close();
  }
  standaloneNow.current += 31_000;
  const refreshedSession = await httpJson(`${standaloneBase}/api/session`, {
    headers: { cookie: fallbackSession.cookieHeader },
  });
  assert.equal(refreshedSession.status, 200, refreshedSession.text);
  const refreshedData = refreshedSession.body.data ?? refreshedSession.body;
  assert.equal(refreshedData.authenticated, false);
  const afterRefreshRevoke = await fallbackSession.client("/api/v/rolev/read-check?branch_id=B2");
  assert.equal(afterRefreshRevoke.status, 401, afterRefreshRevoke.text);

  // REV-P0c-001(c): explicit company vertical disable denies sso-code and sso-check.
  const disableDriver = await openDriver({ engine: "sqlite", path: hostDbPath });
  try {
    await disableDriver.execute(`UPDATE companies SET enabled_modules_json = ? WHERE id = ?`, [
      JSON.stringify({
        inventory: false,
        payroll: false,
        projects: false,
        selfEmployedTax: false,
        verticals: { rolev: false },
      }),
      companyId,
    ]);
  } finally {
    await disableDriver.close();
  }
  const disabledCode = await adminSession.hostClient.request("/api/auth/sso-code", {
    method: "POST",
    body: { verticalId: "rolev", audience, companyId },
  });
  assert.equal(disabledCode.status, 403, disabledCode.text);
  assert.equal(disabledCode.body.code, "E_AUTH_DENIED");
  const disabledCheck = await hostService("/api/auth/sso-check", {
    sub: adminId,
    companyId,
    verticalId: "rolev",
    requestedAction: "rolev:read",
    mode: "standard",
  });
  assert.equal(disabledCheck.status, 200, disabledCheck.text);
  assert.equal(disabledCheck.body.data.allowed, false);
  assert.equal(disabledCheck.body.data.code, "E_AUTH_DENIED");
});

test("P0c REV-P0c-003: vertical-scoped public nonce hashes and atomic concurrent rate-limit upserts across engines", async (t) => {
  for (const engine of ["sqlite", "turso", "postgres"]) {
    await withEngine(engine, t, async (driver) => {
      if (!driver) return;
      const fixedNow = new Date("2027-03-01T12:00:00.000Z");
      const key = generateSsoKeyPair("p0cpubkey01", {
        activatedAt: new Date(fixedNow.getTime() - 60_000).toISOString(),
      });
      const manifestA = makePublicOnlyManifest("puba");
      const manifestB = makePublicOnlyManifest("pubb");
      const startHost = async (manifest) => {
        return await startStandaloneVerticalHost({
          manifest,
          driver,
          host: "127.0.0.1",
          port: 0,
          now: () => fixedNow,
          trustProxy: true,
          sso: {
            keyring: [key.entry],
            issuer: "https://public-host.test",
            audience: manifest.id,
            serviceToken: "unused-token",
            now: () => fixedNow,
          },
          log: () => undefined,
        });
      };
      const hostA = await startHost(manifestA);
      const hostB = await startHost(manifestB);
      try {
        const baseA = hostA.url.replace(/\/$/, "");
        const baseB = hostB.url.replace(/\/$/, "");
        const sharedNonce = randomBytes(16).toString("hex");
        const crossPing = async (base, verticalId, ip) =>
          httpJson(`${base}/public/${verticalId}/ping`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": ip,
              "x-idempotency-nonce": sharedNonce,
            },
            body: { nonce: sharedNonce },
          });
        const pingA = await crossPing(baseA, "puba", "203.0.113.10");
        assert.equal(pingA.status, 200, pingA.text);
        const pingB = await crossPing(baseB, "pubb", "203.0.113.11");
        assert.equal(pingB.status, 200, pingB.text);
        const placeholder1 = driver.engineName === "postgres" ? "$1" : "?";
        const nonceRows = await driver.query(
          `SELECT vertical_id FROM vertical_public_nonces WHERE vertical_id IN (${placeholder1}, ${driver.engineName === "postgres" ? "$2" : "?"}) ORDER BY vertical_id`,
          ["puba", "pubb"],
        );
        assert.deepEqual(nonceRows.map((row) => String(row.vertical_id)), ["puba", "pubb"]);

        const concurrentCount = 16;
        const concurrentIp = "203.0.113.12";
        const requests = Array.from({ length: concurrentCount }, () => {
          const nonce = randomBytes(16).toString("hex");
          return httpJson(`${baseA}/public/puba/ping`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": concurrentIp,
              "x-idempotency-nonce": nonce,
            },
            body: { nonce },
          });
        });
        const responses = await Promise.all(requests);
        for (const response of responses) assert.equal(response.status, 200, response.text);
        const rateRows = await driver.query(
          `SELECT hit_count FROM vertical_public_rate_limits WHERE vertical_id = ${placeholder1} ORDER BY hit_count DESC LIMIT 1`,
          ["puba"],
        );
        assert.equal(Number(rateRows[0]?.hit_count), concurrentCount);
      } finally {
        await hostA.close();
        await hostB.close();
      }
    });
  }
});
