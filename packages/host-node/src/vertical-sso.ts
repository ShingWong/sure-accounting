// SPDX-License-Identifier: MIT
// Ed25519 delegated SSO assertions, zero-URL backend code exchange, SQL replay
// prevention and durable signed push-revocation callback delivery. Generic MIT
// Generic host primitives only; no vertical-specific business logic.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import type { StoreDriver, StoreExecutor } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import { placeholderFor } from "./driver.js";
import { newId } from "./schema.js";

export interface SsoKeyEntry {
  readonly kid: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem?: string;
  readonly activatedAt: string;
  readonly retiredAt?: string | null;
}

export interface SsoKeyRingOptions {
  readonly clockSkewSeconds?: number;
  readonly now?: () => number | Date | string;
}

export interface SsoKeyRingInputObject {
  readonly keys: readonly SsoKeyEntry[];
  readonly clockSkewSeconds?: number;
  readonly now?: () => number | Date | string;
}

export interface SsoAssertionClaims {
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly companyId: string;
  readonly verticalId: string;
  readonly roles: readonly string[];
  readonly scopes: Readonly<Record<string, readonly string[]>>;
  readonly roleScopes: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
  readonly portalOnly: boolean;
  readonly mfaVerified: boolean;
  readonly mfaVerifiedAt: number | null;
  readonly iat: number;
  readonly nbf: number;
  readonly exp: number;
  readonly jti: string;
}

export interface SsoVerifyAssertionOptions {
  readonly expectedIss?: string;
  readonly expectedAud?: string | readonly string[];
  readonly expectedVerticalId?: string;
  readonly expectedCompanyId?: string;
  readonly iss?: string;
  readonly aud?: string | readonly string[];
  readonly verticalId?: string;
  readonly companyId?: string;
  readonly now?: Date | number | string;
  readonly clockSkewSeconds?: number;
  readonly maxLifetimeSeconds?: number;
  readonly requireMfa?: boolean;
  readonly mfaMaxAgeSeconds?: number;
}

export interface SsoCallbackSignature {
  readonly keyId: string;
  readonly timestamp: string;
  readonly nonce: string;
  readonly signature: string;
}

export interface SsoCallbackVerifyInput {
  readonly rawBody: string;
  readonly keyId?: string;
  readonly timestamp?: string;
  readonly nonce?: string;
  readonly signature?: string;
  readonly headers?: Record<string, unknown>;
  readonly now?: Date | number | string;
  readonly clockSkewSeconds?: number;
}

export interface SsoCallbackVerificationResult {
  readonly ok: true;
  readonly keyId: string;
  readonly timestamp: number;
  readonly nonce: string;
}

const KID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function nowToMs(value?: Date | number | string): number {
  if (value === undefined) return Date.now();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return Number.NaN;
    return Math.abs(value) < 1e11 ? value * 1000 : value;
  }
  const parsed = Date.parse(value);
  return parsed;
}

function isoOrThrow(value: string, label: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new AccountingError("E_CLI_ARGS", `${label} must be a UTC ISO timestamp`);
  return new Date(ms).toISOString();
}

function normalizeExpiresAt(value: unknown, fallbackMs: number, label = "expiresAt"): string {
  if (value === undefined || value === null) return new Date(fallbackMs).toISOString();
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new AccountingError("E_CLI_ARGS", `${label} is invalid`);
    return value.toISOString();
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new AccountingError("E_CLI_ARGS", `${label} is invalid`);
    const ms = Math.abs(value) < 1e11 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) throw new AccountingError("E_CLI_ARGS", `${label} is invalid`);
    return new Date(ms).toISOString();
  }
  throw new AccountingError("E_CLI_ARGS", `${label} is invalid`);
}

function base64urlEncode(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function base64urlJson(value: unknown): string {
  return base64urlEncode(JSON.stringify(value));
}

function denied(message: string, details?: Record<string, unknown>): never {
  throw new AccountingError("E_AUTH_DENIED", message, details);
}

function uniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; errcode?: unknown; errno?: unknown; message?: unknown };
  const code = String(record.code ?? "");
  const errcode = Number(record.errcode ?? record.errno ?? 0);
  return (
    code === "23505" ||
    code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
    code === "SQLITE_CONSTRAINT_UNIQUE" ||
    errcode === 1555 ||
    errcode === 2067 ||
    /unique constraint|primary key|duplicate key/i.test(String(record.message ?? ""))
  );
}

interface ParsedKeyEntry {
  readonly entry: SsoKeyEntry;
  readonly publicKey: KeyObject;
  readonly privateKey?: KeyObject;
  readonly activatedMs: number;
  readonly retiredMs: number | null;
}

export class SsoKeyRing {
  readonly clockSkewSeconds: number;
  private readonly entries: readonly ParsedKeyEntry[];
  private readonly byKid: Map<string, ParsedKeyEntry>;
  private readonly nowFn: () => number | Date | string;

  constructor(
    keysOrInput: readonly SsoKeyEntry[] | SsoKeyRingInputObject,
    options: SsoKeyRingOptions | number = {},
  ) {
    const normalizedOptions: SsoKeyRingOptions =
      typeof options === "number" ? { clockSkewSeconds: options } : options;
    const input: SsoKeyRingInputObject = Array.isArray(keysOrInput)
      ? { keys: keysOrInput as readonly SsoKeyEntry[] }
      : (keysOrInput as SsoKeyRingInputObject);
    if (!input || !Array.isArray(input.keys)) {
      throw new AccountingError("E_CLI_ARGS", "SSO keyring requires a keys array");
    }
    const skew = Number(normalizedOptions.clockSkewSeconds ?? input.clockSkewSeconds ?? 30);
    if (!Number.isFinite(skew) || skew < 0) {
      throw new AccountingError("E_CLI_ARGS", "SSO clockSkewSeconds must be a non-negative number");
    }
    this.clockSkewSeconds = skew;
    this.nowFn = normalizedOptions.now ?? input.now ?? (() => Date.now());
    const byKid = new Map<string, ParsedKeyEntry>();
    const parsed: ParsedKeyEntry[] = [];
    for (const raw of input.keys) {
      if (!raw || typeof raw !== "object") {
        throw new AccountingError("E_CLI_ARGS", "SSO key entry must be an object");
      }
      const kid = String(raw.kid ?? "");
      if (!KID_RE.test(kid)) {
        throw new AccountingError("E_CLI_ARGS", `invalid SSO key id "${kid}"`);
      }
      if (byKid.has(kid)) throw new AccountingError("E_CLI_ARGS", `duplicate SSO key id "${kid}"`);
      if (typeof raw.publicKeyPem !== "string" || raw.publicKeyPem.trim() === "") {
        throw new AccountingError("E_CLI_ARGS", `SSO key "${kid}" requires publicKeyPem`);
      }
      let publicKey: KeyObject;
      let privateKey: KeyObject | undefined;
      try {
        publicKey = createPublicKey(raw.publicKeyPem);
        if (publicKey.asymmetricKeyType !== "ed25519") {
          throw new Error("public key is not Ed25519");
        }
      } catch (error) {
        throw new AccountingError(
          "E_CLI_ARGS",
          `SSO key "${kid}" publicKeyPem is not a valid Ed25519 SPKI PEM`,
          undefined,
          { cause: error },
        );
      }
      if (raw.privateKeyPem !== undefined) {
        try {
          privateKey = createPrivateKey(raw.privateKeyPem);
          if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("private key is not Ed25519");
        } catch (error) {
          throw new AccountingError(
            "E_CLI_ARGS",
            `SSO key "${kid}" privateKeyPem is not a valid Ed25519 PKCS8 PEM`,
            undefined,
            { cause: error },
          );
        }
      }
      const activatedAt = isoOrThrow(String(raw.activatedAt ?? ""), `SSO key "${kid}" activatedAt`);
      const retiredAt =
        raw.retiredAt === undefined || raw.retiredAt === null || raw.retiredAt === ""
          ? null
          : isoOrThrow(String(raw.retiredAt), `SSO key "${kid}" retiredAt`);
      const item: ParsedKeyEntry = {
        entry: Object.freeze({
          kid,
          publicKeyPem: raw.publicKeyPem,
          ...(raw.privateKeyPem !== undefined ? { privateKeyPem: raw.privateKeyPem } : {}),
          activatedAt,
          ...(raw.retiredAt !== undefined ? { retiredAt } : {}),
        }),
        publicKey,
        ...(privateKey ? { privateKey } : {}),
        activatedMs: Date.parse(activatedAt),
        retiredMs: retiredAt === null ? null : Date.parse(retiredAt),
      };
      parsed.push(item);
      byKid.set(kid, item);
    }
    this.entries = Object.freeze(parsed);
    this.byKid = byKid;
  }

  static fromKeys(
    keys: readonly SsoKeyEntry[],
    options: SsoKeyRingOptions = {},
  ): SsoKeyRing {
    return new SsoKeyRing(keys, options);
  }

  listKeys(): readonly SsoKeyEntry[] {
    return Object.freeze(this.entries.map((entry) => entry.entry));
  }

  private keyIsUsable(item: ParsedKeyEntry, nowMs: number, skewSeconds: number): boolean {
    if (nowMs < item.activatedMs - skewSeconds * 1000) return false;
    if (item.retiredMs !== null && nowMs >= item.retiredMs + skewSeconds * 1000) return false;
    return true;
  }

  private currentNowMs(now?: Date | number | string): number {
    const ms = now === undefined ? nowToMs(this.nowFn()) : nowToMs(now);
    if (!Number.isFinite(ms)) throw new AccountingError("E_CLI_ARGS", "invalid SSO clock value");
    return ms;
  }

  private activeSigningEntry(now?: Date | number | string, requestedKid?: string): ParsedKeyEntry {
    const nowMs = this.currentNowMs(now);
    if (requestedKid !== undefined) {
      const entry = this.byKid.get(requestedKid);
      if (!entry || !entry.privateKey || !this.keyIsUsable(entry, nowMs, this.clockSkewSeconds)) {
        throw new AccountingError("E_AUTH_UNAVAILABLE", `SSO signing key "${requestedKid}" is not active`);
      }
      return entry;
    }
    const active = this.entries
      .filter(
        (entry) =>
          entry.privateKey !== undefined &&
          entry.activatedMs <= nowMs &&
          (entry.retiredMs === null || nowMs < entry.retiredMs),
      )
      .sort((left, right) => right.activatedMs - left.activatedMs);
    if (active.length === 0) {
      throw new AccountingError("E_AUTH_UNAVAILABLE", "no active Ed25519 SSO signing key is available");
    }
    return active[0]!;
  }

  signAssertion(
    claims: SsoAssertionClaims,
    options: { readonly now?: Date | number | string; readonly kid?: string } = {},
  ): string {
    const entry = this.activeSigningEntry(options.now, options.kid);
    const header = { alg: "EdDSA", typ: "sure-sso+jwt", kid: entry.entry.kid };
    const signingInput = `${base64urlJson(header)}.${base64urlJson(claims)}`;
    const signature = cryptoSign(null, Buffer.from(signingInput, "utf8"), entry.privateKey!);
    return `${signingInput}.${base64urlEncode(signature)}`;
  }

  sign(
    claims: SsoAssertionClaims,
    options: { readonly now?: Date | number | string; readonly kid?: string } = {},
  ): string {
    return this.signAssertion(claims, options);
  }

  verifyAssertion(token: string, options: SsoVerifyAssertionOptions = {}): SsoAssertionClaims {
    if (typeof token !== "string" || token.length === 0 || token.length > 16 * 1024) {
      denied("invalid SSO assertion");
    }
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some((part) => !BASE64URL_RE.test(part))) {
      denied("invalid SSO assertion format");
    }
    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
      payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    } catch {
      denied("invalid SSO assertion encoding");
    }
    if (!header || typeof header !== "object" || Array.isArray(header)) denied("invalid SSO assertion header");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) denied("invalid SSO assertion payload");
    if (header.alg !== "EdDSA") denied("SSO assertion alg must be EdDSA");
    if (header.typ !== "sure-sso+jwt") denied("SSO assertion typ must be sure-sso+jwt");
    const kid = typeof header.kid === "string" ? header.kid : "";
    if (!KID_RE.test(kid)) denied("invalid SSO assertion key id");
    const key = this.byKid.get(kid);
    if (!key) denied("unknown SSO assertion key id", { kid });
    const nowMs = this.currentNowMs(options.now);
    const skew = options.clockSkewSeconds ?? this.clockSkewSeconds;
    if (!Number.isFinite(skew) || skew < 0) denied("invalid SSO clock skew configuration");
    if (!this.keyIsUsable(key, nowMs, skew)) {
      denied(key.retiredMs !== null && nowMs >= key.retiredMs + skew * 1000 ? "SSO key is retired" : "SSO key is not yet active", { kid });
    }
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
    let signature: Buffer;
    try {
      signature = Buffer.from(parts[2]!, "base64url");
    } catch {
      denied("invalid SSO assertion signature encoding");
    }
    let valid = false;
    try {
      valid = cryptoVerify(null, signingInput, key.publicKey, signature);
    } catch {
      valid = false;
    }
    if (!valid) denied("invalid SSO assertion signature");

    const str = (name: string): string => {
      const value = payload[name];
      if (typeof value !== "string" || value.trim() === "" || value.length > 1024) {
        denied(`invalid SSO assertion ${name}`);
      }
      return value;
    };
    const iss = str("iss");
    const aud = str("aud");
    const sub = str("sub");
    const companyId = str("companyId");
    const verticalId = str("verticalId");
    const jti = str("jti");
    if (!Array.isArray(payload.roles) || payload.roles.some((role) => typeof role !== "string" || role.trim() === "")) {
      denied("invalid SSO assertion roles");
    }
    const roles = Object.freeze((payload.roles as string[]).map((role) => role.trim()));
    if (!payload.scopes || typeof payload.scopes !== "object" || Array.isArray(payload.scopes)) {
      denied("invalid SSO assertion scopes");
    }
    const scopesOut: Record<string, readonly string[]> = {};
    for (const [scopeKey, scopeValue] of Object.entries(payload.scopes as Record<string, unknown>)) {
      if (!scopeKey || !Array.isArray(scopeValue) || scopeValue.some((value) => typeof value !== "string")) {
        denied("invalid SSO assertion scopes");
      }
      scopesOut[scopeKey] = Object.freeze([...(scopeValue as string[])]);
    }
    const roleScopesOut: Record<string, Readonly<Record<string, readonly string[]>>> = {};
    if (payload.roleScopes !== undefined) {
      if (!payload.roleScopes || typeof payload.roleScopes !== "object" || Array.isArray(payload.roleScopes)) {
        denied("invalid SSO assertion roleScopes");
      }
      for (const [roleId, rawRoleScopes] of Object.entries(payload.roleScopes as Record<string, unknown>)) {
        if (!roleId || !rawRoleScopes || typeof rawRoleScopes !== "object" || Array.isArray(rawRoleScopes)) {
          denied("invalid SSO assertion roleScopes");
        }
        const perRole: Record<string, readonly string[]> = {};
        for (const [scopeKey, scopeValue] of Object.entries(rawRoleScopes as Record<string, unknown>)) {
          if (
            !scopeKey ||
            !Array.isArray(scopeValue) ||
            scopeValue.some((value) => typeof value !== "string")
          ) {
            denied("invalid SSO assertion roleScopes");
          }
          perRole[scopeKey] = Object.freeze([...(scopeValue as string[])]);
        }
        roleScopesOut[roleId] = Object.freeze(perRole);
      }
    }
    if (typeof payload.portalOnly !== "boolean") denied("invalid SSO assertion portalOnly");
    if (typeof payload.mfaVerified !== "boolean") denied("invalid SSO assertion mfaVerified");
    if (payload.mfaVerifiedAt !== null && (typeof payload.mfaVerifiedAt !== "number" || !Number.isFinite(payload.mfaVerifiedAt))) {
      denied("invalid SSO assertion mfaVerifiedAt");
    }
    const intClaim = (name: string): number => {
      const value = payload[name];
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
        denied(`invalid SSO assertion ${name}`);
      }
      return value;
    };
    const iat = intClaim("iat");
    const nbf = intClaim("nbf");
    const exp = intClaim("exp");
    const maxLifetime = options.maxLifetimeSeconds ?? 60;
    if (exp <= iat || exp - iat > maxLifetime || maxLifetime > 60) {
      denied("SSO assertion lifetime exceeds the 60 second maximum");
    }
    const nowSec = nowMs / 1000;
    if (nowSec < nbf - skew) denied("SSO assertion is not yet valid");
    if (nowSec > exp + skew) denied("SSO assertion is expired");
    const expectedIss = options.expectedIss ?? options.iss;
    const expectedAudRaw = options.expectedAud ?? options.aud;
    const expectedAud = Array.isArray(expectedAudRaw) ? expectedAudRaw : expectedAudRaw === undefined ? undefined : [expectedAudRaw];
    const expectedVerticalId = options.expectedVerticalId ?? options.verticalId;
    const expectedCompanyId = options.expectedCompanyId ?? options.companyId;
    if (expectedIss !== undefined && iss !== expectedIss) denied("SSO assertion issuer mismatch");
    if (expectedAud !== undefined && !expectedAud.includes(aud)) denied("SSO assertion audience mismatch");
    if (expectedVerticalId !== undefined && verticalId !== expectedVerticalId) denied("SSO assertion vertical mismatch");
    if (expectedCompanyId !== undefined && companyId !== expectedCompanyId) denied("SSO assertion company mismatch");

    const claims: SsoAssertionClaims = {
      iss,
      aud,
      sub,
      companyId,
      verticalId,
      roles,
      scopes: Object.freeze(scopesOut),
      roleScopes: Object.freeze(roleScopesOut),
      portalOnly: payload.portalOnly,
      mfaVerified: payload.mfaVerified,
      mfaVerifiedAt: payload.mfaVerifiedAt === null ? null : (payload.mfaVerifiedAt as number),
      iat,
      nbf,
      exp,
      jti,
    };
    if (options.requireMfa === true) {
      const maxAge = options.mfaMaxAgeSeconds ?? 900;
      const verifiedAt = claims.mfaVerifiedAt;
      if (
        claims.mfaVerified !== true ||
        typeof verifiedAt !== "number" ||
        !Number.isFinite(verifiedAt) ||
        nowSec - verifiedAt < -skew ||
        nowSec - verifiedAt > maxAge
      ) {
        throw new AccountingError("E_MFA_REQUIRED", "SSO assertion MFA verification is missing or stale");
      }
    }
    return Object.freeze(claims);
  }

  verify(token: string, options: SsoVerifyAssertionOptions = {}): SsoAssertionClaims {
    return this.verifyAssertion(token, options);
  }

  signCallback(rawBody: string | Uint8Array, options: { readonly now?: Date | number | string; readonly nonce?: string } = {}): SsoCallbackSignature {
    const entry = this.activeSigningEntry(options.now);
    const nowMs = this.currentNowMs(options.now);
    const timestamp = String(Math.floor(nowMs / 1000));
    const nonce = options.nonce ?? randomBytes(16).toString("hex");
    if (typeof nonce !== "string" || nonce.length < 8 || nonce.length > 256 || !/^[A-Za-z0-9_-]+$/.test(nonce)) {
      throw new AccountingError("E_CLI_ARGS", "SSO callback nonce must be 8..256 base64url characters");
    }
    const bodyText = typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8");
    const signature = cryptoSign(
      null,
      Buffer.from(`${timestamp}.${nonce}.${bodyText}`, "utf8"),
      entry.privateKey!,
    );
    return Object.freeze({
      keyId: entry.entry.kid,
      timestamp,
      nonce,
      signature: base64urlEncode(signature),
    });
  }

  signRevocationCallback(
    rawBody: string | Uint8Array,
    options: { readonly now?: Date | number | string; readonly nonce?: string } = {},
  ): SsoCallbackSignature {
    return this.signCallback(rawBody, options);
  }

  signRevocation(rawBody: string | Uint8Array, options: { readonly now?: Date | number | string; readonly nonce?: string } = {}): SsoCallbackSignature {
    return this.signCallback(rawBody, options);
  }

  signCallbackHeaders(
    rawBody: string | Uint8Array,
    options: { readonly now?: Date | number | string; readonly nonce?: string } = {},
  ): Record<string, string> {
    const signed = this.signCallback(rawBody, options);
    return {
      "X-Sure-Sso-KeyId": signed.keyId,
      "X-Sure-Sso-Timestamp": signed.timestamp,
      "X-Sure-Sso-Nonce": signed.nonce,
      "X-Sure-Sso-Signature": signed.signature,
    };
  }

  verifyCallback(input: SsoCallbackVerifyInput): SsoCallbackVerificationResult {
    if (!input || typeof input !== "object") denied("invalid SSO callback");
    const headers = input.headers ?? {};
    const readHeader = (name: string): string | undefined => {
      if (typeof input[name as keyof SsoCallbackVerifyInput] === "string") {
        return String(input[name as keyof SsoCallbackVerifyInput]);
      }
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === name.toLowerCase()) {
          return Array.isArray(value) ? String(value[0] ?? "") : value === undefined ? undefined : String(value);
        }
      }
      return undefined;
    };
    const keyId = readHeader("keyId") ?? readHeader("x-sure-sso-keyid") ?? "";
    const timestamp = readHeader("timestamp") ?? readHeader("x-sure-sso-timestamp") ?? "";
    const nonce = readHeader("nonce") ?? readHeader("x-sure-sso-nonce") ?? "";
    const signatureText = readHeader("signature") ?? readHeader("x-sure-sso-signature") ?? "";
    if (!KID_RE.test(keyId) || !/^\d{1,16}$/.test(timestamp) || !nonce || nonce.length > 256) {
      denied("invalid SSO revocation callback headers");
    }
    if (!BASE64URL_RE.test(signatureText)) denied("invalid SSO revocation callback signature encoding");
    const nowMs = this.currentNowMs(input.now);
    const skew = input.clockSkewSeconds ?? this.clockSkewSeconds;
    const timestampSec = Number(timestamp);
    if (Math.abs(nowMs / 1000 - timestampSec) > skew) {
      denied("SSO revocation callback timestamp is outside the allowed skew");
    }
    const key = this.byKid.get(keyId);
    if (!key) denied("unknown SSO revocation callback key id", { kid: keyId });
    if (!this.keyIsUsable(key, nowMs, skew)) denied("SSO revocation callback key is not active", { kid: keyId });
    const bodyText = typeof input.rawBody === "string" ? input.rawBody : Buffer.from(input.rawBody as Uint8Array).toString("utf8");
    let valid = false;
    try {
      valid = cryptoVerify(
        null,
        Buffer.from(`${timestamp}.${nonce}.${bodyText}`, "utf8"),
        key.publicKey,
        Buffer.from(signatureText, "base64url"),
      );
    } catch {
      valid = false;
    }
    if (!valid) denied("invalid SSO revocation callback signature");
    return Object.freeze({ ok: true, keyId, timestamp: timestampSec, nonce });
  }
}

export function signSsoAssertion(
  keyring: SsoKeyRing,
  claims: SsoAssertionClaims,
  options: { readonly now?: Date | number | string; readonly kid?: string } = {},
): string {
  return keyring.signAssertion(claims, options);
}

export function verifySsoAssertion(
  keyring: SsoKeyRing,
  token: string,
  options: SsoVerifyAssertionOptions = {},
): SsoAssertionClaims {
  return keyring.verifyAssertion(token, options);
}

export function generateSsoKeyPair(
  kid: string,
  options: { readonly activatedAt?: string | Date; readonly retiredAt?: string | Date | null } = {},
): { readonly entry: SsoKeyEntry; readonly publicKeyPem: string; readonly privateKeyPem: string } {
  const pair = generateKeyPairSync("ed25519");
  const publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const activatedAt =
    options.activatedAt instanceof Date
      ? options.activatedAt.toISOString()
      : options.activatedAt ?? new Date(Date.now() - 60_000).toISOString();
  const retiredAt =
    options.retiredAt === null || options.retiredAt === undefined
      ? undefined
      : options.retiredAt instanceof Date
        ? options.retiredAt.toISOString()
        : options.retiredAt;
  const entry: SsoKeyEntry = Object.freeze({
    kid,
    publicKeyPem,
    privateKeyPem,
    activatedAt,
    ...(retiredAt !== undefined ? { retiredAt } : {}),
  });
  return { entry, publicKeyPem, privateKeyPem };
}

export interface ConsumeSsoJtiInput {
  readonly jti: string;
  readonly issuer: string;
  readonly audience: string;
  readonly expiresAt: string | number | Date;
  readonly consumedAt?: string | number | Date;
  readonly now?: string | number | Date;
}

export async function consumeSsoJti(
  executor: StoreExecutor | StoreDriver,
  input: ConsumeSsoJtiInput,
): Promise<{ readonly jti: string; readonly expiresAt: string; readonly consumedAt: string }> {
  const jti = String(input?.jti ?? "").trim();
  const issuer = String(input?.issuer ?? "").trim();
  const audience = String(input?.audience ?? "").trim();
  if (!jti || jti.length > 512) throw new AccountingError("E_CLI_ARGS", "SSO jti is required");
  if (!issuer || issuer.length > 512) throw new AccountingError("E_CLI_ARGS", "SSO issuer is required");
  if (!audience || audience.length > 512) throw new AccountingError("E_CLI_ARGS", "SSO audience is required");
  const nowMs = nowToMs(input.now);
  if (!Number.isFinite(nowMs)) throw new AccountingError("E_CLI_ARGS", "invalid SSO replay clock value");
  const expiresAt = normalizeExpiresAt(input.expiresAt, nowMs + 60_000);
  const consumedAt = normalizeExpiresAt(input.consumedAt, nowMs, "consumedAt");
  const p = (index: number) => placeholderFor(executor as never, index);
  try {
    await executor.execute(
      `INSERT INTO sso_replay_cache (jti, issuer, audience, expires_at, consumed_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)})`,
      [jti, issuer, audience, expiresAt, consumedAt] as never[],
    );
  } catch (error) {
    if (uniqueViolation(error)) {
      throw new AccountingError("E_AUTH_DENIED", "SSO assertion or callback replay detected", { jti }, { cause: error });
    }
    throw error;
  }
  return { jti, expiresAt, consumedAt };
}

export async function pruneSsoReplayCache(
  driver: StoreDriver,
  now: Date | number | string = new Date(),
): Promise<number> {
  const nowMs = nowToMs(now);
  if (!Number.isFinite(nowMs)) throw new AccountingError("E_CLI_ARGS", "invalid prune clock value");
  const p = (index: number) => placeholderFor(driver, index);
  const result = await driver.execute(
    `DELETE FROM sso_replay_cache WHERE expires_at <= ${p(1)}`,
    [new Date(nowMs).toISOString()] as never[],
  );
  return result.affectedRows;
}

export type SsoRevocationEventType = "user.revoked" | "role.revoked" | "session.revoked";

export interface SsoRevocationTarget {
  readonly url: string;
  readonly companyId?: string | null;
  readonly verticalId?: string | null;
  readonly timeoutMs?: number;
}

export interface SsoRevocationEventInput {
  readonly companyId: string;
  readonly userId: string;
  readonly verticalId?: string | null;
  readonly role?: string | null;
  readonly eventType: SsoRevocationEventType;
  readonly payload?: Record<string, unknown>;
  readonly occurredAt?: string | number | Date;
  readonly targets?: readonly SsoRevocationTarget[];
  readonly targetUrl?: string;
  readonly targetUrls?: readonly string[];
}

export interface SsoRevocationOutboxEntry {
  readonly id: string;
  readonly companyId: string;
  readonly userId: string;
  readonly verticalId: string | null;
  readonly targetUrl: string;
  readonly eventType: SsoRevocationEventType;
  readonly payload: Record<string, unknown>;
  readonly status: "pending" | "sending" | "delivered" | "failed" | "dead_letter";
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly lastError: string | null;
  readonly deliveredAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DeliverSsoRevocationBatchOptions {
  readonly workerId: string;
  readonly keyring?: SsoKeyRing;
  readonly keyRing?: SsoKeyRing;
  readonly now?: Date | (() => Date);
  readonly limit?: number;
  readonly leaseMs?: number;
  readonly maxAttempts?: number;
  readonly baseBackoffMs?: number;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  readonly fetchImpl?: typeof fetch;
}

function ssoResolveNow(now?: Date | (() => Date)): Date {
  if (typeof now === "function") return now();
  if (now instanceof Date) return new Date(now.getTime());
  return new Date();
}

function parsePayloadJson(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

function mapRevocationRow(row: Record<string, unknown>): SsoRevocationOutboxEntry {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    userId: String(row.user_id),
    verticalId: row.vertical_id == null ? null : String(row.vertical_id),
    targetUrl: String(row.target_url),
    eventType: String(row.event_type) as SsoRevocationEventType,
    payload: parsePayloadJson(row.payload_json),
    status: String(row.status) as SsoRevocationOutboxEntry["status"],
    attempts: Number(row.attempts ?? 0),
    nextAttemptAt: String(row.next_attempt_at),
    leaseOwner: row.lease_owner == null ? null : String(row.lease_owner),
    leaseExpiresAt: row.lease_expires_at == null ? null : String(row.lease_expires_at),
    lastError: row.last_error == null ? null : String(row.last_error),
    deliveredAt: row.delivered_at == null ? null : String(row.delivered_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function enqueueSsoRevocation(
  executor: StoreExecutor | StoreDriver,
  input: SsoRevocationEventInput,
  extraTargets?: readonly SsoRevocationTarget[],
): Promise<{ readonly enqueued: number; readonly ids: readonly string[] }> {
  const companyId = String(input?.companyId ?? "").trim();
  const userId = String(input?.userId ?? "").trim();
  if (!companyId) throw new AccountingError("E_CLI_ARGS", "companyId is required");
  if (!userId) throw new AccountingError("E_CLI_ARGS", "userId is required");
  const eventType = String(input.eventType ?? "") as SsoRevocationEventType;
  if (!["user.revoked", "role.revoked", "session.revoked"].includes(eventType)) {
    throw new AccountingError("E_CLI_ARGS", `invalid SSO revocation eventType "${String(input.eventType)}"`);
  }
  const verticalId =
    input.verticalId === undefined || input.verticalId === null || input.verticalId === ""
      ? null
      : String(input.verticalId);
  const occurredMs = nowToMs(input.occurredAt);
  if (!Number.isFinite(occurredMs)) throw new AccountingError("E_CLI_ARGS", "invalid SSO revocation occurredAt");
  const occurredAt = new Date(occurredMs).toISOString();
  const targets: SsoRevocationTarget[] = [
    ...(Array.isArray(input.targets) ? input.targets : []),
    ...(Array.isArray(extraTargets) ? extraTargets : []),
  ];
  if (typeof input.targetUrl === "string" && input.targetUrl.trim() !== "") {
    targets.push({ url: input.targetUrl.trim(), companyId, verticalId });
  }
  if (Array.isArray(input.targetUrls)) {
    for (const url of input.targetUrls) {
      if (typeof url === "string" && url.trim() !== "") targets.push({ url: url.trim(), companyId, verticalId });
    }
  }
  const matched = targets.filter((target) => {
    if (!target || typeof target.url !== "string" || target.url.trim() === "") return false;
    if (target.companyId && target.companyId !== companyId) return false;
    if (target.verticalId && verticalId !== null && target.verticalId !== verticalId) return false;
    return true;
  });
  if (matched.length === 0) return { enqueued: 0, ids: [] };
  const payload: Record<string, unknown> = {
    ...(input.payload ?? {}),
    eventType,
    companyId,
    userId,
    verticalId,
    ...(input.role ? { role: String(input.role) } : {}),
    occurredAt,
  };
  const payloadJson = JSON.stringify(payload);
  const p = (index: number) => placeholderFor(executor as never, index);
  const ids: string[] = [];
  for (const target of matched) {
    const id = newId();
    const values = [
      id,
      companyId,
      userId,
      verticalId,
      target.url.trim(),
      eventType,
      payloadJson,
      "pending",
      0,
      occurredAt,
      null,
      null,
      null,
      null,
      occurredAt,
      occurredAt,
    ];
    const marks = values.map((_, index) => p(index + 1)).join(", ");
    await executor.execute(
      `INSERT INTO sso_revocation_outbox (id, company_id, user_id, vertical_id, target_url, event_type, payload_json, status, attempts, next_attempt_at, lease_owner, lease_expires_at, last_error, delivered_at, created_at, updated_at) VALUES (${marks})`,
      values as never[],
    );
    ids.push(id);
  }
  return { enqueued: ids.length, ids };
}

export async function deliverSsoRevocationBatch(
  driver: StoreDriver,
  options: DeliverSsoRevocationBatchOptions,
): Promise<readonly SsoRevocationOutboxEntry[]> {
  const workerId = String(options?.workerId ?? "").trim();
  if (!workerId) throw new AccountingError("E_CLI_ARGS", "workerId is required");
  const deliveryKeyring = options.keyring ?? options.keyRing;
  if (!(deliveryKeyring instanceof SsoKeyRing)) {
    throw new AccountingError("E_CLI_ARGS", "keyring is required for SSO revocation delivery");
  }
  const nowDate = ssoResolveNow(options.now);
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const limit = Math.trunc(options.limit ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new AccountingError("E_CLI_ARGS", "limit must be between 1 and 1000");
  }
  const leaseMs = Math.max(1, Math.trunc(options.leaseMs ?? 30_000));
  const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? 5));
  const baseBackoffMs = Math.max(0, Math.trunc(options.baseBackoffMs ?? 1000));
  const timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? 5000));
  const fetchImpl = options.fetch ?? options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const leaseExpires = new Date(nowMs + leaseMs).toISOString();
  const claimedIds = await driver.withTransaction(async (tx) => {
    const p = (index: number) => placeholderFor(tx as never, index);
    const lockClause = driver.engineName === "postgres" ? " FOR UPDATE SKIP LOCKED" : "";
    const candidates = await tx.query(
      `SELECT id FROM sso_revocation_outbox WHERE (status = ${p(1)}) OR (status = ${p(2)} AND next_attempt_at <= ${p(3)}) OR (status = ${p(4)} AND (lease_expires_at IS NULL OR lease_expires_at <= ${p(5)})) ORDER BY created_at, id LIMIT ${p(6)}${lockClause}`,
      ["pending", "failed", nowIso, "sending", nowIso, limit] as never[],
    );
    const ids: string[] = [];
    for (const row of candidates) {
      const id = String(row.id);
      const updated = await tx.execute(
        `UPDATE sso_revocation_outbox SET status = ${p(1)}, lease_owner = ${p(2)}, lease_expires_at = ${p(3)}, updated_at = ${p(4)} WHERE id = ${p(5)} AND ((status = ${p(6)}) OR (status = ${p(7)} AND next_attempt_at <= ${p(8)}) OR (status = ${p(9)} AND (lease_expires_at IS NULL OR lease_expires_at <= ${p(10)})))`,
        [
          "sending",
          workerId,
          leaseExpires,
          nowIso,
          id,
          "pending",
          "failed",
          nowIso,
          "sending",
          nowIso,
        ] as never[],
      );
      if (updated.affectedRows === 1) {
        ids.push(id);
        if (ids.length >= limit) break;
      }
    }
    return ids;
  });
  if (claimedIds.length === 0) return [];
  const pRoot = (index: number) => placeholderFor(driver, index);
  const marks = claimedIds.map((_, index) => pRoot(index + 1)).join(", ");
  const claimedRows = await driver.query(
    `SELECT * FROM sso_revocation_outbox WHERE id IN (${marks}) AND status = 'sending' AND lease_owner = ${pRoot(claimedIds.length + 1)} ORDER BY created_at, id`,
    [...claimedIds, workerId] as never[],
  );
  const results: SsoRevocationOutboxEntry[] = [];
  for (const row of claimedRows) {
    const entry = mapRevocationRow(row);
    const attemptNumber = entry.attempts + 1;
    const startResult = await driver.execute(
      `UPDATE sso_revocation_outbox SET attempts = ${pRoot(1)}, updated_at = ${pRoot(2)} WHERE id = ${pRoot(3)} AND status = 'sending' AND lease_owner = ${pRoot(4)}`,
      [attemptNumber, nowIso, entry.id, workerId] as never[],
    );
    if (startResult.affectedRows !== 1) continue;
    const assertLease = (result: { readonly affectedRows: number }): void => {
      if (result.affectedRows !== 1) {
        throw new AccountingError("E_CONFLICT", "SSO revocation outbox lease lost", {
          entryId: entry.id,
          workerId,
        });
      }
    };
    let delivered = false;
    let errorMessage = "";
    try {
      const rawBody = JSON.stringify(entry.payload);
      const signed = deliveryKeyring.signCallback(rawBody, { now: nowDate });
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("SSO revocation callback timed out"));
        }, timeoutMs);
      });
      try {
        const response = await Promise.race([
          fetchImpl(entry.targetUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-sure-sso-keyid": signed.keyId,
              "x-sure-sso-timestamp": signed.timestamp,
              "x-sure-sso-nonce": signed.nonce,
              "x-sure-sso-signature": signed.signature,
            },
            body: rawBody,
            signal: controller.signal,
          }),
          timeoutPromise,
        ]);
        if (!response.ok) {
          errorMessage = `SSO revocation callback failed with HTTP ${response.status}`;
        } else {
          delivered = true;
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    if (delivered) {
      const result = await driver.execute(
        `UPDATE sso_revocation_outbox SET status = 'delivered', delivered_at = ${pRoot(1)}, lease_owner = NULL, lease_expires_at = NULL, last_error = NULL, updated_at = ${pRoot(2)} WHERE id = ${pRoot(3)} AND status = 'sending' AND lease_owner = ${pRoot(4)}`,
        [nowIso, nowIso, entry.id, workerId] as never[],
      );
      assertLease(result);
    } else if (attemptNumber >= maxAttempts) {
      const result = await driver.execute(
        `UPDATE sso_revocation_outbox SET status = 'dead_letter', lease_owner = NULL, lease_expires_at = NULL, last_error = ${pRoot(1)}, updated_at = ${pRoot(2)} WHERE id = ${pRoot(3)} AND status = 'sending' AND lease_owner = ${pRoot(4)}`,
        [errorMessage.slice(0, 1000), nowIso, entry.id, workerId] as never[],
      );
      assertLease(result);
    } else {
      const delay = baseBackoffMs * 2 ** Math.max(0, attemptNumber - 1);
      const nextAttempt = new Date(nowMs + delay).toISOString();
      const result = await driver.execute(
        `UPDATE sso_revocation_outbox SET status = 'failed', next_attempt_at = ${pRoot(1)}, lease_owner = NULL, lease_expires_at = NULL, last_error = ${pRoot(2)}, updated_at = ${pRoot(3)} WHERE id = ${pRoot(4)} AND status = 'sending' AND lease_owner = ${pRoot(5)}`,
        [nextAttempt, errorMessage.slice(0, 1000), nowIso, entry.id, workerId] as never[],
      );
      assertLease(result);
    }
    const finalRows = await driver.query(
      `SELECT * FROM sso_revocation_outbox WHERE id = ${pRoot(1)}`,
      [entry.id] as never[],
    );
    if (finalRows[0]) results.push(mapRevocationRow(finalRows[0]));
  }
  return results;
}
