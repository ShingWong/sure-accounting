// SPDX-License-Identifier: MIT
// Opt-in auth, TOTP MFA, hierarchical RBAC + separation-of-duties policy, and
// durable SQL-backed users/sessions backed by @shing.wong/sure-state 0.2.0.
// The dependency is loaded lazily inside the factory.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import type { StoreDriver, StoreExecutor } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import { readSecretEnv } from "./secret-env.js";
import { placeholderFor, placeholderStyleFor, sqlExecutorFor } from "./driver.js";
import { boolParam, newId, readBool } from "./schema.js";
import {
  deliverSsoRevocationBatch,
  enqueueSsoRevocation,
  type SsoKeyRing,
  type SsoRevocationEventInput,
  type SsoRevocationTarget,
} from "./vertical-sso.js";

export type AccountingRole =
  | "system_admin"
  | "company_owner"
  | "controller"
  | "bookkeeper"
  | "ap_ar_clerk"
  | "auditor"
  | "agent_scoped"
  | "payroll_clerk"
  | "payroll_approver";

const ACCOUNTING_ROLE_SET = new Set<string>([
  "system_admin",
  "company_owner",
  "controller",
  "bookkeeper",
  "ap_ar_clerk",
  "auditor",
  "agent_scoped",
  "payroll_clerk",
  "payroll_approver",
]);

const ADMIN_POLICY_ROLES = new Set<string>(["system_admin", "company_owner", "controller"]);

export interface AuthorizationContext {
  companyId?: string;
  resource?: string;
  amountMinor?: number | bigint | string;
  creatorId?: string;
}

export interface RoleIdentity {
  id: string;
  roles?: string[];
  companyRoles?: Record<string, string[]>;
  metadata?: Record<string, unknown>;
}

export interface AccountingAuthOptions {
  driver: StoreDriver;
  now?: () => number;
  sessionMaxAgeMs?: number;
  mfaIssuer?: string;
  recoveryCodeCount?: number;
  ssoRevocationTargets?:
    | readonly SsoRevocationTarget[]
    | ((event: SsoRevocationEventInput) => readonly SsoRevocationTarget[]);
  ssoRevocationDelivery?: {
    readonly keyring: SsoKeyRing;
    readonly fetch?: typeof fetch;
    readonly timeoutMs?: number;
    readonly maxAttempts?: number;
    readonly baseBackoffMs?: number;
    readonly workerId?: string;
  };
}

export interface UserSummary {
  id: string;
  email: string;
  displayName: string;
  isSystemAdmin: boolean;
  status: string;
  roles: string[];
  mfaEnabled: boolean;
}

export interface MfaRequirement {
  required: boolean;
  policy: string;
  reason?: string;
}

export interface ServicePrincipalContext {
  readonly id: string;
  readonly companyId: string;
  readonly name: string;
  readonly keyId: string;
  readonly allowedVerticalIds: readonly string[];
  readonly expiresAt?: string;
}

export interface ServicePrincipalSummary {
  readonly id: string;
  readonly companyId: string;
  readonly name: string;
  readonly keyId: string;
  readonly allowedVerticalIds: readonly string[];
  readonly status: "active" | "revoked";
  readonly rotatedFromId: string | null;
  readonly expiresAt: string | null;
  readonly createdAt: string;
  readonly createdBy: string | null;
  readonly revokedAt: string | null;
  readonly revokedBy: string | null;
}

export type VerticalRoleAudience = "internal" | "portal";

export interface VerticalRolePolicy {
  readonly id: string;
  readonly audience: VerticalRoleAudience;
  readonly actions: readonly string[];
  readonly unscopedInternal?: boolean;
  readonly sodPairs?: readonly (readonly [string, string])[];
  readonly mfaStepUpActions?: readonly string[];
}

export interface VerticalRbacPolicyInput {
  readonly actions: readonly string[];
  readonly roles: readonly VerticalRolePolicy[];
  readonly userScopeFields?: readonly { readonly key: string; readonly label?: string; readonly required?: boolean }[];
}

export interface ActiveMembershipAssignment {
  readonly id: string;
  readonly companyId: string;
  readonly userId: string;
  readonly role: string;
  readonly verticalId: string | null;
  readonly revokedAt: string | null;
}

export interface VerticalAuthorizationInput {
  readonly principal?: { readonly id?: string; readonly userId?: string; readonly roles?: readonly string[] } | null;
  readonly userId?: string;
  readonly companyId: string;
  readonly activeMemberships?: readonly (Partial<ActiveMembershipAssignment> & {
    readonly membershipId?: string;
    readonly vertical_id?: string | null;
    readonly revoked_at?: string | null;
    readonly scopes?:
      | Readonly<Record<string, string | readonly string[] | ReadonlySet<string>>>
      | readonly {
          readonly scopeKey?: string;
          readonly scope_key?: string;
          readonly scopeValue?: string;
          readonly scope_value?: string;
        }[];
  })[];
  readonly verticalId: string;
  readonly verticalEnabled?: boolean;
  readonly action: string;
  readonly resourceScope?: Readonly<Record<string, unknown>> | null;
  readonly mfaState?: {
    readonly verified?: boolean;
    readonly mfaVerified?: boolean;
    readonly mfaAuthenticated?: boolean;
    readonly verifiedAt?: number | null;
    readonly now?: number;
  } | null;
  /** Optional transaction-bound executor for Mode A route authorization. */
  readonly executor?: StoreExecutor;
}

export interface AccountingAuth {
  readonly name: string;
  readonly mfaIssuer: string;
  register(email: string, password: string): Promise<{ token: string; identity: RoleIdentity; expiresAt: number; mfaVerified?: boolean; mfaAuthenticated?: boolean; mfaMethod?: string }>;
  bootstrapOwner(input: {
    email: string;
    password: string;
    displayName?: string;
    companyId?: string;
  }): Promise<{ token: string; identity: RoleIdentity; expiresAt: number; mfaVerified?: boolean; mfaAuthenticated?: boolean; mfaMethod?: string }>;
  login(email: string, password: string, mfa?: { code?: string; recoveryCode?: string }): Promise<{ token: string; identity: RoleIdentity; expiresAt: number; mfaVerified?: boolean; mfaAuthenticated?: boolean; mfaMethod?: string }>;
  logout(token: string): Promise<void>;
  getSession(token: string): Promise<{ identity: RoleIdentity; expiresAt: number; mfaVerified?: boolean; mfaAuthenticated?: boolean; mfaMethod?: string; mfaVerifiedAt?: number } | null>;
  assignRole(input: {
    companyId: string;
    userId: string;
    role: string;
    verticalId?: string | null;
    actorId?: string | null;
    policy?: unknown;
    id?: string;
  }): Promise<{ id: string }>;
  setRoles(input: {
    companyId: string;
    userId: string;
    roles: readonly string[];
    actorId?: string | null;
  }): Promise<{ roles: string[] }>;
  revokeRole(input: { companyId: string; userId: string; role: string; actorId?: string | null }): Promise<void>;
  rolesFor(userId: string, companyId: string): Promise<string[]>;
  getUser(userId: string): Promise<UserSummary | null>;
  membershipsForUser(userId: string): Promise<Array<{ companyId: string; roles: string[] }>>;
  activeMembershipsForUser(userId: string, companyId?: string): Promise<ActiveMembershipAssignment[]>;
  registerVerticalPolicy(verticalId: string, rbac: VerticalRbacPolicyInput): void;
  hasVerticalPolicy(verticalId: string): boolean;
  roleAudience(role: string): VerticalRoleAudience | undefined;
  isPortalOnly(roles: readonly string[]): boolean;
  authorizeVertical(input: VerticalAuthorizationInput): Promise<void>;
  mfaRequirement(userId: string, companyId?: string): Promise<MfaRequirement>;
  authorize(identity: RoleIdentity, action: string, context?: AuthorizationContext): Promise<void>;
  can(identity: RoleIdentity, action: string, context?: AuthorizationContext): Promise<boolean>;
  evaluate(identity: RoleIdentity, action: string, context?: AuthorizationContext): Promise<{ allowed: boolean; reason: string }>;
  enrollMfa(token: string): Promise<{ secret: string; otpauthUri: string; recoveryCodes: string[] }>;
  confirmMfa(token: string, code: string): Promise<void>;
  verifyMfa(token: string, code: string, options?: { method?: "totp" | "recovery"; time?: number }): Promise<{ token: string }>;
  disableMfa(token: string, code: string): Promise<void>;
  changePassword(token: string, currentPassword: string, newPassword: string): Promise<void>;
  isMfaEnabled(userId: string): boolean;
  listUsers(companyId?: string): Promise<UserSummary[]>;
  createUser(email: string, password: string, displayName?: string): Promise<UserSummary>;
  setUserStatus(userId: string, status: "active" | "locked" | "disabled"): Promise<void>;
  setUserSystemAdmin(userId: string, isSystemAdmin: boolean): Promise<void>;
  revokeUserSessions(userId: string, exceptToken?: string): Promise<void>;
  createServicePrincipal(input: {
    companyId: string;
    name: string;
    allowedVerticalIds: readonly string[];
    expiresAt?: string | Date;
    actorId?: string | null;
  }): Promise<{ id: string; keyId: string; secret: string; allowedVerticalIds: string[]; companyId: string }>;
  rotateServicePrincipalSecret(input: {
    id: string;
    companyId: string;
    actorId?: string | null;
    expiresAt?: string | Date;
  }): Promise<{ id: string; keyId: string; secret: string }>;
  revokeServicePrincipal(input: { id: string; companyId: string; actorId?: string | null }): Promise<void>;
  authenticateServicePrincipal(bearerToken: string): Promise<ServicePrincipalContext>;
  listServicePrincipals(companyId: string): Promise<ServicePrincipalSummary[]>;
}

function buildAccountingPolicy(state: {
  createRbacPolicy: (options: unknown) => unknown;
}): unknown {
  return state.createRbacPolicy({
    roles: {
      system_admin: {
        permissions: [{ action: "*" }],
      },
      auditor: {
        permissions: [
          {
            action: [
              "journal:read",
              "account:read",
              "report:read",
              "period:read",
              "worm:verify",
              "audit:read",
              "ai:read",
              "inventory:read",
              "project:read",
              "commission:read",
              "payroll:read",
            ],
          },
        ],
      },
      ap_ar_clerk: {
        inherits: ["auditor"],
        permissions: [
          {
            action: [
              "invoice:manage",
              "bill:manage",
              "customer:manage",
              "vendor:manage",
              "payment:manage",
              "ai:manage",
              "inventory:read",
              "inventory:manage",
              "project:read",
              "project:manage",
            ],
          },
          { action: "journal:draft" },
        ],
      },
      bookkeeper: {
        inherits: ["ap_ar_clerk"],
        permissions: [
          { action: "journal:draft" },
          { action: ["journal:read", "account:read", "report:read", "period:read"], creator: "any" },
          { action: ["payroll:read"] },
          {
            action: [
              "bank:import",
              "reconciliation:manage",
              "fx:manage",
              "budget:manage",
              "scheduled:manage",
              "dimension:manage",
            ],
          },
        ],
      },
      controller: {
        inherits: ["bookkeeper"],
        permissions: [
          { action: ["journal:approve", "journal:post"], creator: "other" },
          { action: ["period:soft-close", "period:hard-close", "period:year-end-close", "period:open", "period:reopen"] },
          {
            action: [
              "account:manage",
              "coa:apply",
              "report:export",
              "worm:verify",
              "ai:approve",
              "inventory:adjust",
              "project:approve",
              "project:bill",
              "commission:read",
              "commission:approve",
              "payroll:read",
              "payroll:export",
            ],
          },
          { action: ["payroll:approve", "payroll:post"], creator: "other" },
        ],
      },
      company_owner: {
        inherits: ["controller"],
        permissions: [
          {
            action: [
              "company:manage",
              "user:manage",
              "role:grant",
              "policy:set",
              "worm:configure",
              "backup:run",
              "payroll:prepare",
              "payroll:pii:write",
            ],
          },
        ],
      },
      payroll_clerk: {
        permissions: [
          { action: ["commission:read", "payroll:read", "payroll:prepare", "payroll:pii:write"] },
        ],
      },
      payroll_approver: {
        permissions: [
          { action: ["commission:read", "commission:approve", "payroll:read", "payroll:export"] },
          { action: ["payroll:approve", "payroll:post"], creator: "other" },
        ],
      },
      agent_scoped: {
        permissions: [
          { action: ["journal:read", "account:read", "report:read", "inventory:read", "project:read", "payroll:read"] },
          { action: "journal:draft" },
          {
            action: [
              "journal:post",
              "period:hard-close",
              "worm:configure",
              "inventory:manage",
              "inventory:adjust",
              "project:manage",
              "project:approve",
              "project:bill",
              "commission:approve",
              "payroll:prepare",
              "payroll:approve",
              "payroll:post",
              "payroll:export",
              "payroll:pii:write",
            ],
            effect: "deny",
          },
        ],
      },
    },
    sod: [
      {
        id: "sod-agent-controller",
        roles: ["agent_scoped", "controller"],
        reason: "A scoped AI agent cannot also hold a human controller role",
      },
      {
        id: "sod-draft-approve",
        roles: ["bookkeeper", "controller"],
        reason: "Bookkeeper drafting and controller approval must be separate assignments",
      },
      {
        id: "sod-payroll-clerk-approver",
        roles: ["payroll_clerk", "payroll_approver"],
        reason: "Payroll preparation and approval must be separate assignments",
      },
    ],
    defaultEffect: "deny",
  });
}

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: string | Buffer,
  keylen: number,
) => Promise<Buffer>;

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const hash = (await scryptAsync(password, salt, 64)).toString("hex");
  return `${salt}:${hash}`;
}

// A valid-shaped dummy hash so missing-user logins still pay one scrypt cost
// and respond in constant time relative to wrong-password logins.
const DUMMY_PASSWORD_HASH = `${"0".repeat(32)}:${"0".repeat(128)}`;

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, expected] = stored.split(":");
  if (!salt || !expected) return false;
  const actual = (await scryptAsync(password, salt, 64)).toString("hex");
  const actualBuf = Buffer.from(actual);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

const SERVICE_SECRET_PREFIX = "sa_sp_";
const SERVICE_KEY_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SERVICE_SECRET_RE = /^[A-Za-z0-9_-]{16,256}$/;
const DUMMY_SERVICE_SECRET_HASH = "scrypt$" + "0".repeat(32) + "$" + "0".repeat(128);

async function hashServiceSecret(secret: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const hash = (await scryptAsync(secret, salt, 64)).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

async function verifyServiceSecret(secret: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = parts[1]!;
  const expected = parts[2]!;
  if (!/^[0-9a-f]+$/i.test(salt) || !/^[0-9a-f]+$/i.test(expected)) return false;
  const actual = (await scryptAsync(secret, salt, 64)).toString("hex");
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function validateServiceVerticalIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AccountingError("E_CLI_ARGS", "allowedVerticalIds must be a non-empty array");
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !/^[a-z][a-z0-9-]{1,31}$/.test(item)) {
      throw new AccountingError("E_CLI_ARGS", `invalid allowed vertical id "${String(item)}"`);
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function serviceExpiry(value: string | Date | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new AccountingError("E_CLI_ARGS", "expiresAt must be a valid ISO date or timestamp");
  }
  return date.toISOString();
}

function parseAllowedVerticalIds(raw: unknown): string[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

function validatePassword(password: string): void {
  if (typeof password !== "string" || password.length < 8) {
    throw new AccountingError("E_CLI_ARGS", "Password must be at least 8 characters", { field: "password" });
  }
  if (!/[A-Z]/.test(password)) {
    throw new AccountingError("E_CLI_ARGS", "Password must contain an uppercase letter", { field: "password" });
  }
  if (!/\d/.test(password)) {
    throw new AccountingError("E_CLI_ARGS", "Password must contain a digit", { field: "password" });
  }
}

function normalizeEmail(email: string): string {
  const normalized = String(email ?? "").toLowerCase().trim();
  if (!normalized || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new AccountingError("E_CLI_ARGS", "A valid email is required", { field: "email" });
  }
  return normalized;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

function mapAuthError(error: unknown): AccountingError {
  if (error instanceof AccountingError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/Invalid MFA|recovery code|TOTP/i.test(message)) {
    return new AccountingError("E_MFA_INVALID", message, undefined, { cause: error });
  }
  if (/Invalid credentials|Session|User not found|Email is required|disabled|locked/i.test(message)) {
    return new AccountingError("E_AUTH_UNAUTHENTICATED", message, undefined, { cause: error });
  }
  return new AccountingError("E_AUTH_DENIED", message, undefined, { cause: error });
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function parseMfaKey(raw: string, label: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  try {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === 32) return decoded;
  } catch {
    // fall through to error
  }
  if (Buffer.byteLength(trimmed, "utf8") === 32) return Buffer.from(trimmed, "utf8");
  throw new AccountingError(
    "E_MFA_CONFIG",
    `${label} must be a 32-byte key encoded as 64 hex characters or base64`,
  );
}

function mfaKeyRing(): Buffer[] {
  const primary = readSecretEnv("SURE_ACCOUNTING_MFA_KEY");
  if (!primary || primary.trim().length === 0) {
    throw new AccountingError(
      "E_MFA_CONFIG",
      "MFA encryption is not configured: set SURE_ACCOUNTING_MFA_KEY (or SURE_ACCOUNTING_MFA_KEY_FILE / systemd LoadCredential)",
    );
  }
  const keys = [parseMfaKey(primary, "SURE_ACCOUNTING_MFA_KEY")];
  const oldKeys = readSecretEnv("SURE_ACCOUNTING_MFA_OLD_KEYS") ?? "";
  for (const [index, part] of oldKeys.split(",").map((item) => item.trim()).filter(Boolean).entries()) {
    keys.push(parseMfaKey(part, `SURE_ACCOUNTING_MFA_OLD_KEYS[${index}]`));
  }
  return keys;
}

interface MfaState {
  secret?: string;
  pendingSecret?: string;
  lastCounter?: number;
}

function encryptMfaState(userId: string, state: MfaState): string {
  const key = mfaKeyRing()[0]!;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(userId, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

function decryptMfaState(userId: string, envelope: unknown): MfaState {
  if (typeof envelope !== "string" || !envelope.startsWith("v1:")) {
    throw new AccountingError(
      "E_MFA_CONFIG",
      "legacy plaintext or malformed TOTP secret rejected; re-enroll MFA under encrypted storage",
    );
  }
  const parts = envelope.split(":");
  if (parts.length !== 4) {
    throw new AccountingError("E_MFA_CONFIG", "malformed encrypted MFA envelope");
  }
  const keys = mfaKeyRing();
  let lastError: unknown;
  for (const key of keys) {
    try {
      const iv = Buffer.from(parts[1]!, "base64");
      const tag = Buffer.from(parts[2]!, "base64");
      const ciphertext = Buffer.from(parts[3]!, "base64");
      if (iv.length !== 12 || tag.length !== 16) throw new Error("bad envelope lengths");
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(Buffer.from(userId, "utf8"));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      const parsed = JSON.parse(plaintext) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as MfaState) : {};
    } catch (error) {
      lastError = error;
    }
  }
  throw new AccountingError(
    "E_MFA_CONFIG",
    "failed to decrypt MFA secret (wrong key or corrupted envelope)",
    undefined,
    { cause: lastError },
  );
}

interface ExecutorLike {
  query(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
  execute(sql: string, params?: readonly unknown[]): Promise<unknown>;
}

export async function createAccountingAuth(options: AccountingAuthOptions): Promise<AccountingAuth> {
  const state = await import("@shing.wong/sure-state");
  const executor = sqlExecutorFor(options.driver);
  const sessionStore = state.createSqlSessionStore({
    executor,
    placeholder: placeholderStyleFor(options.driver),
    table: "sure_state_sessions",
    autoInit: true,
  });
  const policy = buildAccountingPolicy(state as never) as {
    can(identity: RoleIdentity, action: string, entity?: unknown, context?: AuthorizationContext): boolean;
    evaluate(identity: RoleIdentity, action: string, entity?: unknown, context?: AuthorizationContext): { allowed: boolean; reason: string };
  };
  const issuer = options.mfaIssuer ?? "sure-accounting";
  const now = options.now ?? Date.now;
  const maxAgeMs = options.sessionMaxAgeMs ?? 86400_000;
  const recoveryCodeCount = options.recoveryCodeCount ?? 10;
  const ph = (index: number) => placeholderFor(options.driver, index);
  const b = (value: boolean) => boolParam(options.driver, value);
  const mfaEnabledCache = new Map<string, boolean>();
  const mfaFailureCounts = new Map<string, number>();
  const verticalPolicies = new Map<
    string,
    {
      readonly actions: Set<string>;
      readonly roles: Map<string, VerticalRolePolicy>;
      readonly requiredScopeKeys: ReadonlySet<string>;
    }
  >();
  const verticalRoleOwners = new Map<string, { readonly verticalId: string; readonly role: VerticalRolePolicy }>();

  // Load MFA state once so isMfaEnabled() stays synchronous and durable.
  try {
    const rows = await options.driver.query("SELECT user_id, enabled FROM user_mfa");
    for (const row of rows) mfaEnabledCache.set(String(row.user_id), readBool(row.enabled));
  } catch {
    // auth schema not applied yet; the first write will surface the error.
  }

  interface UserRow {
    id: string;
    email: string;
    display_name: string;
    password_hash: string;
    is_system_admin: unknown;
    status: string;
  }

  function phFor(exec: ExecutorLike): (index: number) => string {
    return (index: number) => placeholderFor(exec as never, index);
  }

  async function cleanupOrphanedVerticalScopes(
    exec: ExecutorLike,
    companyId: string,
    userId: string,
    verticalId: string | null,
  ): Promise<void> {
    if (!verticalId) return;
    const p = phFor(exec);
    const active = await exec.query(
      `SELECT id FROM company_memberships WHERE company_id = ${p(1)} AND user_id = ${p(2)} AND vertical_id = ${p(3)} AND revoked_at IS NULL LIMIT 1`,
      [companyId, userId, verticalId] as never[],
    );
    if (active.length === 0) {
      await exec.execute(
        `DELETE FROM user_role_scopes WHERE company_id = ${p(1)} AND user_id = ${p(2)} AND vertical_id = ${p(3)}`,
        [companyId, userId, verticalId] as never[],
      );
    }
  }

  async function appendRoleAuditEvent(
    exec: ExecutorLike,
    input: {
      readonly companyId: string;
      readonly actorId: string | null;
      readonly eventType: string;
      readonly objType?: string;
      readonly objId: string;
      readonly summary: Record<string, unknown>;
    },
  ): Promise<void> {
    const p = phFor(exec);
    const timestamp = new Date(now()).toISOString();
    const prevRows = await exec.query(
      `SELECT audit_hash FROM audit_events WHERE company_id = ${p(1)} ORDER BY created_at DESC, id DESC LIMIT 1`,
      [input.companyId],
    );
    const prev = prevRows[0]?.audit_hash ? String(prevRows[0].audit_hash) : "";
    const id = newId();
    const hash = createHash("sha256")
      .update(
        `${prev}|${input.companyId}|${input.eventType}|membership|${input.objId}|${JSON.stringify(input.summary)}|${timestamp}`,
        "utf8",
      )
      .digest("hex");
    const values = [
      id,
      input.companyId,
      input.actorId,
      "system",
      input.eventType,
      input.objType ?? "company_membership",
      input.objId,
      JSON.stringify(input.summary),
      prev || null,
      hash,
      timestamp,
    ];
    const marks = values.map((_, index) => p(index + 1)).join(", ");
    await exec.execute(
      `INSERT INTO audit_events (id, company_id, actor_user_id, actor_role, event_type, obj_type, obj_id, summary_json, prev_audit_hash, audit_hash, created_at) VALUES (${marks})`,
      values as never[],
    );
  }

  function resolveSsoTargets(event: SsoRevocationEventInput): readonly SsoRevocationTarget[] {
    const configured = options.ssoRevocationTargets;
    if (!configured) return [];
    try {
      const resolved = typeof configured === "function" ? configured(event) : configured;
      return Array.isArray(resolved) ? resolved : [];
    } catch {
      return [];
    }
  }

  async function enqueueSsoRevocationEvents(
    exec: ExecutorLike,
    events: readonly Omit<SsoRevocationEventInput, "targets">[],
  ): Promise<void> {
    if (!options.ssoRevocationTargets) return;
    for (const event of events) {
      const targets = resolveSsoTargets({ ...event, targets: [] });
      if (targets.length === 0) continue;
      await enqueueSsoRevocation(exec as unknown as StoreExecutor, { ...event, targets });
    }
  }

  async function enqueueUserMembershipRevocations(
    exec: ExecutorLike,
    userId: string,
    eventType: "user.revoked" | "session.revoked" | "role.revoked",
    occurredAt: string,
    actorId: string | null,
  ): Promise<void> {
    if (!options.ssoRevocationTargets) return;
    const p = phFor(exec);
    const rows = await exec.query(
      `SELECT DISTINCT company_id, vertical_id, role FROM company_memberships WHERE user_id = ${p(1)} ORDER BY company_id, vertical_id, role`,
      [userId] as never[],
    );
    const seen = new Set<string>();
    const events: Array<Omit<SsoRevocationEventInput, "targets">> = [];
    for (const row of rows) {
      const companyId = String(row.company_id);
      const verticalId = row.vertical_id == null ? null : String(row.vertical_id);
      const dedupeKey = `${companyId}|${verticalId ?? ""}|${eventType === "role.revoked" ? String(row.role) : ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      events.push({
        companyId,
        userId,
        verticalId,
        ...(eventType === "role.revoked" ? { role: String(row.role) } : {}),
        eventType,
        occurredAt,
        payload: { actorId, ...(eventType === "role.revoked" ? { role: String(row.role) } : {}) },
      });
    }
    if (events.length > 0) await enqueueSsoRevocationEvents(exec, events);
  }

  async function deliverQueuedSsoRevocations(): Promise<void> {
    const delivery = options.ssoRevocationDelivery;
    if (!delivery) return;
    try {
      await deliverSsoRevocationBatch(options.driver, {
        workerId: delivery.workerId ?? `auth-${randomBytes(6).toString("hex")}`,
        keyring: delivery.keyring,
        now: () => new Date(now()),
        ...(delivery.fetch ? { fetch: delivery.fetch } : {}),
        ...(delivery.timeoutMs !== undefined ? { timeoutMs: delivery.timeoutMs } : {}),
        ...(delivery.maxAttempts !== undefined ? { maxAttempts: delivery.maxAttempts } : {}),
        ...(delivery.baseBackoffMs !== undefined ? { baseBackoffMs: delivery.baseBackoffMs } : {}),
      });
    } catch {
      // Durable outbox remains for retry; auth mutation stays committed.
    }
  }

  async function findUserByEmailWith(exec: ExecutorLike, email: string): Promise<UserRow | null> {
    const p = phFor(exec);
    const rows = await exec.query(
      `SELECT id, email, display_name, password_hash, is_system_admin, status FROM users WHERE email = ${p(1)}`,
      [email],
    );
    return (rows[0] as unknown as UserRow | undefined) ?? null;
  }

  async function findUserByIdWith(exec: ExecutorLike, id: string): Promise<UserRow | null> {
    const p = phFor(exec);
    const rows = await exec.query(
      `SELECT id, email, display_name, password_hash, is_system_admin, status FROM users WHERE id = ${p(1)}`,
      [id],
    );
    return (rows[0] as unknown as UserRow | undefined) ?? null;
  }

  const findUserByEmail = (email: string) => findUserByEmailWith(options.driver as unknown as ExecutorLike, email);
  const findUserById = (id: string) => findUserByIdWith(options.driver as unknown as ExecutorLike, id);

  async function createUserRecordWith(
    exec: ExecutorLike,
    rawEmail: string,
    password: string,
    displayName?: string,
    precomputedHash?: string,
  ): Promise<UserRow> {
    const email = normalizeEmail(rawEmail);
    validatePassword(password);
    const existing = await findUserByEmailWith(exec, email);
    if (existing) {
      throw new AccountingError("E_CONFLICT", `email "${email}" is already registered`);
    }
    const id = newId();
    const timestamp = new Date(now()).toISOString();
    const name = (displayName ?? "").trim() || email.split("@")[0] || email;
    const passwordHash = precomputedHash ?? (await hashPassword(password));
    const p = phFor(exec);
    const values = [
      id,
      email,
      name,
      passwordHash,
      b(false),
      "active",
      1,
      timestamp,
      timestamp,
    ];
    const marks = values.map((_, index) => p(index + 1)).join(", ");
    await exec.execute(
      `INSERT INTO users (id, email, display_name, password_hash, is_system_admin, status, version, created_at, updated_at) VALUES (${marks})`,
      values as never[],
    );
    return {
      id,
      email,
      display_name: name,
      password_hash: passwordHash,
      is_system_admin: false,
      status: "active",
    };
  }

  const createUserRecord = (rawEmail: string, password: string, displayName?: string) =>
    createUserRecordWith(options.driver as unknown as ExecutorLike, rawEmail, password, displayName);

  async function newSession(
    user: UserRow,
    mfaVerified: boolean,
    mfaMethod?: "totp" | "recovery",
  ): Promise<{
    token: string;
    identity: RoleIdentity;
    expiresAt: number;
    mfaVerified: boolean;
    mfaAuthenticated: boolean;
    mfaMethod?: "totp" | "recovery";
  }> {
    const token = randomUUID();
    const timestamp = now();
    // Real MFA attestation is true only when a TOTP or recovery code was
    // actually verified for this session; password-only sessions are never
    // treated as MFA-authenticated even when mfaVerified defaults to true.
    const mfaAuthenticated = mfaVerified === true && (mfaMethod === "totp" || mfaMethod === "recovery");
    // Never cache elevated roles (especially system_admin) in the session;
    // authorization always re-derives them from live DB state.
    const identity: RoleIdentity = {
      id: user.id,
      roles: ["user"],
      metadata: { email: user.email, displayName: user.display_name },
    };
    const session = {
      identity,
      token,
      expiresAt: timestamp + maxAgeMs,
      mfaVerified,
      mfaAuthenticated,
      ...(mfaAuthenticated && mfaMethod
        ? { mfaVerifiedAt: timestamp, mfaMethod }
        : {}),
    };
    await sessionStore.set(token, session as never);
    return {
      token,
      identity,
      expiresAt: session.expiresAt,
      mfaVerified,
      mfaAuthenticated,
      ...(mfaAuthenticated && mfaMethod ? { mfaMethod } : {}),
    };
  }

  interface MfaReadResult {
    enabled: boolean;
    state: MfaState;
    recoveryHashes: string[];
    row: Record<string, unknown> | null;
  }

  async function readMfaWith(exec: ExecutorLike, userId: string): Promise<MfaReadResult> {
    const p = phFor(exec);
    const rows = await exec.query(
      `SELECT enabled, totp_secret_encrypted, recovery_codes_hash_json, enrolled_at, last_verified_at FROM user_mfa WHERE user_id = ${p(1)}`,
      [userId],
    );
    const row = rows[0] ?? null;
    if (!row) return { enabled: false, state: {}, recoveryHashes: [], row: null };
    let stateValue: MfaState = {};
    if (row.totp_secret_encrypted !== null && row.totp_secret_encrypted !== undefined && row.totp_secret_encrypted !== "") {
      stateValue = decryptMfaState(userId, row.totp_secret_encrypted);
    }
    const recoveryHashes = parseJson<string[]>(row.recovery_codes_hash_json, []);
    return {
      enabled: readBool(row.enabled),
      state: stateValue && typeof stateValue === "object" ? stateValue : {},
      recoveryHashes: Array.isArray(recoveryHashes) ? recoveryHashes : [],
      row,
    };
  }

  async function writeMfaWith(
    exec: ExecutorLike,
    userId: string,
    enabled: boolean,
    secretState: MfaState,
    recoveryHashes: string[],
    enrolledAt: string | null,
    lastVerifiedAt: string | null,
  ): Promise<void> {
    const p = phFor(exec);
    const values = [
      userId,
      b(enabled),
      encryptMfaState(userId, secretState),
      JSON.stringify(recoveryHashes),
      enrolledAt,
      lastVerifiedAt,
    ];
    const marks = values.map((_, index) => p(index + 1)).join(", ");
    await exec.execute(
      `INSERT INTO user_mfa (user_id, enabled, totp_secret_encrypted, recovery_codes_hash_json, enrolled_at, last_verified_at) VALUES (${marks}) ` +
        "ON CONFLICT (user_id) DO UPDATE SET " +
        "enabled = excluded.enabled, " +
        "totp_secret_encrypted = excluded.totp_secret_encrypted, " +
        "recovery_codes_hash_json = excluded.recovery_codes_hash_json, " +
        "enrolled_at = excluded.enrolled_at, " +
        "last_verified_at = excluded.last_verified_at",
      values as never[],
    );
    mfaEnabledCache.set(userId, enabled);
  }

  async function lockUserRow(exec: ExecutorLike, userId: string): Promise<void> {
    const p = phFor(exec);
    // Row-level lock (PostgreSQL) / serialized write (SQLite/Turso) so two
    // concurrent MFA code verifications cannot both consume one time step.
    await exec.execute(`UPDATE users SET version = version WHERE id = ${p(1)}`, [userId]);
  }

  const readMfa = (userId: string) => readMfaWith(options.driver as unknown as ExecutorLike, userId);
  const writeMfa = (
    userId: string,
    enabled: boolean,
    secretState: MfaState,
    recoveryHashes: string[],
    enrolledAt: string | null,
    lastVerifiedAt: string | null,
  ) => writeMfaWith(options.driver as unknown as ExecutorLike, userId, enabled, secretState, recoveryHashes, enrolledAt, lastVerifiedAt);

  function verifyMfaCode(
    mfa: { enabled: boolean; state: MfaState; recoveryHashes: string[] },
    code: string,
    method: "totp" | "recovery",
    timeMs: number,
  ): { ok: true; nextState: MfaState; nextRecovery: string[] } | { ok: false } {
    const trimmed = String(code ?? "").trim();
    if (method === "totp") {
      const secret = mfa.state.secret;
      if (!secret) return { ok: false };
      const counter = (state.verifyTotpCounter as (secret: string, code: string, opts?: { time?: number }) => number | null)(
        secret,
        trimmed,
        { time: timeMs },
      );
      if (counter === null) return { ok: false };
      if (mfa.state.lastCounter !== undefined && counter <= mfa.state.lastCounter) return { ok: false };
      return { ok: true, nextState: { ...mfa.state, lastCounter: counter }, nextRecovery: mfa.recoveryHashes };
    }
    const result = (state.consumeRecoveryCode as (code: string, hashes: readonly string[]) => { valid: boolean; remainingHashes: string[] })(
      trimmed,
      mfa.recoveryHashes,
    );
    if (!result.valid) return { ok: false };
    return { ok: true, nextState: mfa.state, nextRecovery: result.remainingHashes };
  }

  async function rolesFor(userId: string, companyId: string): Promise<string[]> {
    const rows = await options.driver.query(
      `SELECT role FROM company_memberships WHERE user_id = ${ph(1)} AND company_id = ${ph(2)} AND revoked_at IS NULL ORDER BY role`,
      [userId, companyId],
    );
    return rows.map((row) => String(row.role));
  }

  async function activeMembershipsForUserWith(
    executor: StoreExecutor,
    userId: string,
    companyId?: string,
  ): Promise<ActiveMembershipAssignment[]> {
    const p = (index: number) => placeholderFor(executor as never, index);
    const params: unknown[] = [userId];
    let sql = `SELECT id, company_id, user_id, role, vertical_id, revoked_at FROM company_memberships WHERE user_id = ${p(1)} AND revoked_at IS NULL`;
    if (companyId !== undefined) {
      params.push(companyId);
      sql += ` AND company_id = ${p(2)}`;
    }
    sql += " ORDER BY company_id, role, id";
    const rows = await executor.query(sql, params as never[]);
    return rows.map((row) => ({
      id: String(row.id),
      companyId: String(row.company_id),
      userId: String(row.user_id),
      role: String(row.role),
      verticalId: row.vertical_id === null || row.vertical_id === undefined ? null : String(row.vertical_id),
      revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : String(row.revoked_at),
    }));
  }

  async function activeMembershipsForUser(
    userId: string,
    companyId?: string,
  ): Promise<ActiveMembershipAssignment[]> {
    return activeMembershipsForUserWith(options.driver, userId, companyId);
  }

  async function membershipsForUser(
    userId: string,
  ): Promise<Array<{ companyId: string; roles: string[] }>> {
    const rows = await options.driver.query(
      `SELECT company_id, role FROM company_memberships WHERE user_id = ${ph(1)} AND revoked_at IS NULL ORDER BY company_id, role`,
      [userId],
    );
    const grouped = new Map<string, string[]>();
    for (const row of rows) {
      const companyId = String(row.company_id);
      const list = grouped.get(companyId) ?? [];
      list.push(String(row.role));
      grouped.set(companyId, list);
    }
    return [...grouped.entries()].map(([companyId, roles]) => ({ companyId, roles }));
  }

  async function getUser(userId: string): Promise<UserSummary | null> {
    const user = await findUserById(userId);
    if (!user) return null;
    const memberships = await membershipsForUser(userId);
    const roleSet = new Set<string>();
    for (const membership of memberships) {
      for (const role of membership.roles) roleSet.add(role);
    }
    const isSystemAdmin = readBool(user.is_system_admin);
    if (isSystemAdmin) roleSet.add("system_admin");
    return {
      id: user.id,
      email: user.email,
      displayName: user.display_name,
      isSystemAdmin,
      status: user.status,
      roles: [...roleSet].sort(),
      mfaEnabled: mfaEnabledCache.get(user.id) === true,
    };
  }

  async function companyPolicies(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    try {
      const rows = await options.driver.query("SELECT id, mfa_policy FROM companies");
      for (const row of rows) map.set(String(row.id), String(row.mfa_policy ?? "off"));
    } catch {
      // multi-company module not enabled; policy defaults to off
    }
    return map;
  }

  async function mfaRequirement(userId: string, companyId?: string): Promise<MfaRequirement> {
    const user = await findUserById(userId);
    if (!user) return { required: false, policy: "off" };
    const isSystemAdmin = readBool(user.is_system_admin);
    const policies = await companyPolicies();
    const memberships = companyId
      ? (await membershipsForUser(userId))
          .filter((entry) => entry.companyId === companyId)
      : await membershipsForUser(userId);
    if (companyId && memberships.length === 0 && !isSystemAdmin) {
      return { required: false, policy: "off" };
    }
    if (companyId && memberships.length === 0 && isSystemAdmin) {
      const policy = policies.get(companyId) ?? "off";
      if (policy === "required-admin" || policy === "required-all") {
        return {
          required: true,
          policy,
          reason: `company "${companyId}" requires MFA enrollment`,
        };
      }
      return { required: false, policy };
    }
    for (const membership of memberships) {
      const policy = policies.get(membership.companyId) ?? "off";
      if (policy === "required-all") {
        return {
          required: true,
          policy,
          reason: `company "${membership.companyId}" requires MFA for all users`,
        };
      }
      if (
        policy === "required-admin" &&
        (isSystemAdmin || membership.roles.some((role) => ADMIN_POLICY_ROLES.has(role)))
      ) {
        return {
          required: true,
          policy,
          reason: `company "${membership.companyId}" requires MFA for administrative roles`,
        };
      }
    }
    return { required: false, policy: "off" };
  }

  async function identityWithRoles(identity: RoleIdentity, context?: AuthorizationContext): Promise<RoleIdentity> {
    const user = await findUserById(identity.id);
    const baseRoles = (identity.roles ?? []).filter((role) => role !== "system_admin");
    if (user && readBool(user.is_system_admin) && !baseRoles.includes("system_admin")) {
      baseRoles.push("system_admin");
    }
    if (!context?.companyId) {
      return { ...identity, roles: baseRoles };
    }
    const roles = await rolesFor(identity.id, context.companyId);
    if (user && readBool(user.is_system_admin) && !roles.includes("system_admin")) {
      roles.push("system_admin");
    }
    return {
      ...identity,
      roles: baseRoles,
      companyRoles: { [context.companyId]: roles },
    };
  }

  function assertRole(role: string): string {
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(role)) {
      throw new AccountingError("E_CLI_ARGS", `invalid role identifier "${role}"`, { role });
    }
    if (ACCOUNTING_ROLE_SET.has(role) || verticalRoleOwners.has(role)) return role;
    throw new AccountingError("E_CLI_ARGS", `unknown accounting role "${role}"`, { role });
  }

  function roleAudience(role: string): VerticalRoleAudience | undefined {
    if (ACCOUNTING_ROLE_SET.has(role)) return "internal";
    return verticalRoleOwners.get(role)?.role.audience;
  }

  function isPortalOnly(roles: readonly string[]): boolean {
    return roles.length > 0 && roles.every((role) => roleAudience(role) === "portal");
  }

  function assertNoPortalPrivilegeMix(roles: readonly string[]): void {
    const hasPortal = roles.some((role) => roleAudience(role) === "portal");
    if (hasPortal && roles.some((role) => role === "system_admin" || role === "company_owner")) {
      throw new AccountingError(
        "E_CLI_ARGS",
        "system_admin or company_owner cannot be assigned alongside a portal role",
      );
    }
  }

  async function getValidSession(token: string): Promise<{
    identity: RoleIdentity;
    expiresAt: number;
    mfaVerified?: boolean;
    mfaAuthenticated?: boolean;
    mfaVerifiedAt?: number;
    mfaMethod?: string;
    token: string;
  } | null> {
    const session = await sessionStore.get(token);
    if (!session) return null;
    if (session.expiresAt <= now()) {
      await sessionStore.delete(token);
      return null;
    }
    const user = await findUserById(session.identity.id);
    if (!user || user.status !== "active") {
      await sessionStore.delete(token);
      return null;
    }
    const cleanedIdentity: RoleIdentity = {
      ...session.identity,
      roles: (session.identity.roles ?? []).filter((role) => role !== "system_admin"),
    };
    const stored = session as typeof session & {
      mfaAuthenticated?: boolean;
      mfaMethod?: string;
    };
    const mfaMethod = stored.mfaMethod === "totp" || stored.mfaMethod === "recovery" ? stored.mfaMethod : undefined;
    const mfaAuthenticated =
      stored.mfaAuthenticated === true && stored.mfaVerified !== false && mfaMethod !== undefined;
    return {
      ...session,
      identity: cleanedIdentity,
      mfaAuthenticated,
      ...(mfaMethod ? { mfaMethod } : {}),
      token,
    } as never;
  }

  async function requireSession(token: string): Promise<{
    identity: RoleIdentity;
    expiresAt: number;
    mfaVerified?: boolean;
    mfaAuthenticated?: boolean;
    mfaMethod?: string;
    token: string;
  }> {
    const session = await getValidSession(token);
    if (!session) throw new AccountingError("E_AUTH_UNAUTHENTICATED", "invalid or expired session");
    return session as never;
  }

  async function revokeSessions(userId: string, exceptToken?: string): Promise<void> {
    if (exceptToken) {
      await options.driver.execute(
        `DELETE FROM sure_state_sessions WHERE identity_id = ${ph(1)} AND token_hash <> ${ph(2)}`,
        [userId, tokenHash(exceptToken)] as never[],
      );
    } else {
      await options.driver.execute(
        `DELETE FROM sure_state_sessions WHERE identity_id = ${ph(1)}`,
        [userId] as never[],
      );
    }
  }

  const service: AccountingAuth = {
    get name() {
      return "sure-state-sql";
    },
    mfaIssuer: issuer,
    async register(email, password) {
      try {
        const user = await createUserRecord(email, password);
        return await newSession(user, true);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async bootstrapOwner(input) {
      try {
        const email = normalizeEmail(input.email);
        validatePassword(input.password);
        const passwordHash = await hashPassword(input.password);
        const displayName = (input.displayName ?? "").trim();
        const name = displayName || email.split("@")[0] || email;
        const userId = newId();
        const membershipId = newId();
        const timestamp = new Date(now()).toISOString();
        const companyId = input.companyId ?? "default";
        let userRow: UserRow;
        await options.driver.withTransaction(async (tx) => {
          const exec = tx as unknown as ExecutorLike;
          const p = phFor(exec);
          if (options.driver.engineName === "postgres") {
            // Serialize concurrent first-run bootstrap transactions.
            await exec.query("SELECT pg_advisory_xact_lock(782413457)");
          }
          try {
            await exec.execute(
              "UPDATE books SET updated_at = updated_at WHERE id = (SELECT id FROM books ORDER BY created_at LIMIT 1)",
            );
          } catch {
            // books table may not exist in a standalone auth-only schema
          }
          const countRows = await exec.query("SELECT COUNT(*) AS count FROM users");
          if (Number(countRows[0]?.count ?? 0) > 0) {
            throw new AccountingError(
              "E_AUTH_DENIED",
              "registration is closed; ask a company owner to create a user",
            );
          }
          const userValues = [
            userId,
            email,
            name,
            passwordHash,
            b(false),
            "active",
            1,
            timestamp,
            timestamp,
          ];
          const userMarks = userValues.map((_, index) => p(index + 1)).join(", ");
          await exec.execute(
            `INSERT INTO users (id, email, display_name, password_hash, is_system_admin, status, version, created_at, updated_at) VALUES (${userMarks})`,
            userValues as never[],
          );
          const membershipValues = [membershipId, companyId, userId, "company_owner", null, 1, timestamp];
          const membershipMarks = membershipValues.map((_, index) => p(index + 1)).join(", ");
          await exec.execute(
            `INSERT INTO company_memberships (id, company_id, user_id, role, policy_json, version, created_at) VALUES (${membershipMarks})`,
            membershipValues as never[],
          );
          userRow = {
            id: userId,
            email,
            display_name: name,
            password_hash: passwordHash,
            is_system_admin: false,
            status: "active",
          };
        });
        return await newSession(userRow!, true);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async login(email, password, mfa = {}) {
      try {
        const normalized = normalizeEmail(email);
        const user = await findUserByEmail(normalized);
        if (!user) {
          // Constant-time parity with a real password verification.
          await verifyPassword(password ?? "", DUMMY_PASSWORD_HASH);
          throw new AccountingError("E_AUTH_UNAUTHENTICATED", "Invalid credentials");
        }
        if (!(await verifyPassword(password ?? "", user.password_hash))) {
          throw new AccountingError("E_AUTH_UNAUTHENTICATED", "Invalid credentials");
        }
        if (user.status !== "active") {
          throw new AccountingError("E_AUTH_UNAUTHENTICATED", "Invalid credentials");
        }
        const mfaInfo = await readMfa(user.id);
        let mfaVerified = true;
        let method: "totp" | "recovery" | undefined;
        if (mfaInfo.enabled) {
          mfaVerified = false;
          const timestamp = now();
          if (mfa.code !== undefined && mfa.code !== "") {
            await options.driver.withTransaction(async (tx) => {
              const exec = tx as unknown as ExecutorLike;
              await lockUserRow(exec, user.id);
              const current = await readMfaWith(exec, user.id);
              if (!current.enabled) throw new AccountingError("E_MFA_INVALID", "MFA is not enabled");
              const checked = verifyMfaCode(current, mfa.code!, "totp", timestamp);
              if (!checked.ok) throw new AccountingError("E_MFA_INVALID", "Invalid MFA code");
              await writeMfaWith(
                exec,
                user.id,
                true,
                checked.nextState,
                checked.nextRecovery,
                current.row?.enrolled_at == null ? null : String(current.row.enrolled_at),
                new Date(timestamp).toISOString(),
              );
            });
            mfaVerified = true;
            method = "totp";
          } else if (mfa.recoveryCode !== undefined && mfa.recoveryCode !== "") {
            await options.driver.withTransaction(async (tx) => {
              const exec = tx as unknown as ExecutorLike;
              await lockUserRow(exec, user.id);
              const current = await readMfaWith(exec, user.id);
              if (!current.enabled) throw new AccountingError("E_MFA_INVALID", "MFA is not enabled");
              const checked = verifyMfaCode(current, mfa.recoveryCode!, "recovery", timestamp);
              if (!checked.ok) throw new AccountingError("E_MFA_INVALID", "Invalid MFA code");
              await writeMfaWith(
                exec,
                user.id,
                true,
                checked.nextState,
                checked.nextRecovery,
                current.row?.enrolled_at == null ? null : String(current.row.enrolled_at),
                new Date(timestamp).toISOString(),
              );
            });
            mfaVerified = true;
            method = "recovery";
          }
        } else {
          const requirement = await mfaRequirement(user.id);
          if (requirement.required) mfaVerified = false;
        }
        return await newSession(user, mfaVerified, method);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async logout(token) {
      const raw = token
        ? ((await sessionStore.get(token)) as { identity?: { id?: unknown } } | null)
        : null;
      const userId =
        raw && raw.identity && typeof raw.identity.id === "string" && raw.identity.id.trim() !== ""
          ? raw.identity.id
          : null;
      if (token) await sessionStore.delete(token);
      if (userId) {
        const timestamp = new Date(now()).toISOString();
        await options.driver.withTransaction(async (tx) => {
          await enqueueUserMembershipRevocations(
            tx as unknown as ExecutorLike,
            userId,
            "session.revoked",
            timestamp,
            null,
          );
        });
        await deliverQueuedSsoRevocations();
      }
    },
    async getSession(token) {
      const session = await getValidSession(token);
      if (!session) return null;
      const mfaMethod = session.mfaMethod === "totp" || session.mfaMethod === "recovery" ? session.mfaMethod : undefined;
      return {
        identity: session.identity,
        expiresAt: session.expiresAt,
        ...(session.mfaVerified !== undefined ? { mfaVerified: session.mfaVerified } : {}),
        ...(session.mfaAuthenticated !== undefined ? { mfaAuthenticated: session.mfaAuthenticated === true } : {}),
        ...(mfaMethod ? { mfaMethod } : {}),
        ...(typeof session.mfaVerifiedAt === "number" ? { mfaVerifiedAt: session.mfaVerifiedAt } : {}),
      };
    },
    async assignRole(input) {
      const role = assertRole(input.role);
      const owner = verticalRoleOwners.get(role);
      const verticalId =
        input.verticalId !== undefined
          ? input.verticalId
          : owner?.verticalId ?? null;
      if (owner && verticalId !== owner.verticalId) {
        throw new AccountingError(
          "E_CLI_ARGS",
          `role "${role}" belongs to vertical "${owner.verticalId}", not "${String(verticalId)}"`,
        );
      }
      if (!owner && verticalId !== null) {
        throw new AccountingError("E_CLI_ARGS", `core role "${role}" cannot carry a verticalId`);
      }
      const actorId = input.actorId ?? "system";
      const timestamp = new Date(now()).toISOString();
      let resultId = input.id ?? "";
      await options.driver.withTransaction(async (tx) => {
        const exec = tx as unknown as ExecutorLike;
        const p = phFor(exec);
        const existing = await exec.query(
          `SELECT id, role, revoked_at, vertical_id FROM company_memberships WHERE company_id = ${p(1)} AND user_id = ${p(2)} ORDER BY created_at`,
          [input.companyId, input.userId] as never[],
        );
        const activeOtherRoles = existing
          .filter((row) => String(row.role) !== role && (row.revoked_at === null || row.revoked_at === undefined))
          .map((row) => String(row.role));
        assertNoPortalPrivilegeMix([...activeOtherRoles, role]);
        const target = existing.find((row) => String(row.role) === role);
        if (target) {
          resultId = String(target.id);
          const wasRevoked = target.revoked_at !== null && target.revoked_at !== undefined;
          await exec.execute(
            `UPDATE company_memberships SET vertical_id = ${p(1)}, assigned_by = ${p(2)}, revoked_at = NULL, revoked_by = NULL, policy_json = ${p(3)}, version = version + 1 WHERE id = ${p(4)}`,
            [
              verticalId,
              actorId,
              input.policy === undefined ? null : JSON.stringify(input.policy),
              String(target.id),
            ] as never[],
          );
          await appendRoleAuditEvent(exec, {
            companyId: input.companyId,
            actorId,
            eventType: wasRevoked ? "role.reactivated" : "role.assigned",
            objId: resultId,
            summary: {
              membershipId: resultId,
              userId: input.userId,
              role,
              verticalId,
              reactivated: wasRevoked,
            },
          });
        } else {
          // Match historical singular assignRole behavior: a single existing
          // core role is revoked (not deleted) and replaced by the new role.
          if (existing.length === 1 && !owner) {
            const previous = existing[0]!;
            if (previous.revoked_at === null || previous.revoked_at === undefined) {
              const previousId = String(previous.id);
              await exec.execute(
                `UPDATE company_memberships SET revoked_at = ${p(1)}, revoked_by = ${p(2)}, version = version + 1 WHERE id = ${p(3)}`,
                [timestamp, actorId, previousId] as never[],
              );
              await exec.execute(
                `DELETE FROM user_role_scopes WHERE membership_id = ${p(1)}`,
                [previousId] as never[],
              );
              await appendRoleAuditEvent(exec, {
                companyId: input.companyId,
                actorId,
                eventType: "role.revoked",
                objId: previousId,
                summary: {
                  membershipId: previousId,
                  userId: input.userId,
                  role: String(previous.role),
                  reason: "replaced_by_singular_assignRole",
                },
              });
              await enqueueSsoRevocationEvents(exec, [
                {
                  companyId: input.companyId,
                  userId: input.userId,
                  verticalId:
                    previous.vertical_id === null || previous.vertical_id === undefined
                      ? null
                      : String(previous.vertical_id),
                  role: String(previous.role),
                  eventType: "role.revoked",
                  occurredAt: timestamp,
                  payload: { reason: "replaced_by_singular_assignRole", actorId },
                },
              ]);
            }
          }
          resultId = input.id ?? newId();
          const values = [
            resultId,
            input.companyId,
            input.userId,
            role,
            verticalId,
            actorId,
            null,
            null,
            input.policy === undefined ? null : JSON.stringify(input.policy),
            1,
            timestamp,
          ];
          const marks = values.map((_, index) => p(index + 1)).join(", ");
          await exec.execute(
            `INSERT INTO company_memberships (id, company_id, user_id, role, vertical_id, assigned_by, revoked_at, revoked_by, policy_json, version, created_at) VALUES (${marks})`,
            values as never[],
          );
          await appendRoleAuditEvent(exec, {
            companyId: input.companyId,
            actorId,
            eventType: "role.assigned",
            objId: resultId,
            summary: { membershipId: resultId, userId: input.userId, role, verticalId },
          });
        }
      });
      await deliverQueuedSsoRevocations();
      return { id: resultId };
    },
    async revokeRole(input) {
      const role = assertRole(input.role);
      const actorId = input.actorId ?? "system";
      const timestamp = new Date(now()).toISOString();
      await options.driver.withTransaction(async (tx) => {
        const exec = tx as unknown as ExecutorLike;
        const p = phFor(exec);
        const rows = await exec.query(
          `SELECT id, revoked_at, vertical_id FROM company_memberships WHERE company_id = ${p(1)} AND user_id = ${p(2)} AND role = ${p(3)} LIMIT 1`,
          [input.companyId, input.userId, role] as never[],
        );
        const row = rows[0];
        if (!row) return;
        const id = String(row.id);
        if (row.revoked_at === null || row.revoked_at === undefined) {
          await exec.execute(
            `UPDATE company_memberships SET revoked_at = ${p(1)}, revoked_by = ${p(2)}, version = version + 1 WHERE id = ${p(3)}`,
            [timestamp, actorId, id] as never[],
          );
          await exec.execute(`DELETE FROM user_role_scopes WHERE membership_id = ${p(1)}`, [id] as never[]);
          await appendRoleAuditEvent(exec, {
            companyId: input.companyId,
            actorId,
            eventType: "role.revoked",
            objId: id,
            summary: {
              membershipId: id,
              userId: input.userId,
              role,
              verticalId: row.vertical_id === null || row.vertical_id === undefined ? null : String(row.vertical_id),
            },
          });
          await cleanupOrphanedVerticalScopes(
            exec,
            input.companyId,
            input.userId,
            row.vertical_id === null || row.vertical_id === undefined ? null : String(row.vertical_id),
          );
          await enqueueSsoRevocationEvents(exec, [
            {
              companyId: input.companyId,
              userId: input.userId,
              verticalId:
                row.vertical_id === null || row.vertical_id === undefined ? null : String(row.vertical_id),
              role,
              eventType: "role.revoked",
              occurredAt: timestamp,
              payload: { actorId },
            },
          ]);
        }
      });
      await deliverQueuedSsoRevocations();
    },
    async setRoles(input) {
      const roles: string[] = [];
      for (const item of input.roles) {
        const role = assertRole(String(item ?? "").trim());
        if (!roles.includes(role)) roles.push(role);
      }
      if (roles.length === 0) {
        throw new AccountingError("E_CLI_ARGS", "at least one role is required", { field: "roles" });
      }
      assertNoPortalPrivilegeMix(roles);
      const actorId = input.actorId ?? "system";
      const timestamp = new Date(now()).toISOString();
      await options.driver.withTransaction(async (tx) => {
        const exec = tx as unknown as ExecutorLike;
        const p = phFor(exec);
        const existing = await exec.query(
          `SELECT id, role, revoked_at, vertical_id FROM company_memberships WHERE company_id = ${p(1)} AND user_id = ${p(2)} ORDER BY created_at`,
          [input.companyId, input.userId] as never[],
        );
        const existingByRole = new Map(existing.map((row) => [String(row.role), row]));
        for (const row of existing) {
          const role = String(row.role);
          if (roles.includes(role)) continue;
          if (row.revoked_at !== null && row.revoked_at !== undefined) continue;
          const membershipId = String(row.id);
          await exec.execute(
            `UPDATE company_memberships SET revoked_at = ${p(1)}, revoked_by = ${p(2)}, version = version + 1 WHERE id = ${p(3)}`,
            [timestamp, actorId, membershipId] as never[],
          );
          await exec.execute(
            `DELETE FROM user_role_scopes WHERE membership_id = ${p(1)}`,
            [membershipId] as never[],
          );
          await appendRoleAuditEvent(exec, {
            companyId: input.companyId,
            actorId,
            eventType: "role.revoked",
            objId: membershipId,
            summary: {
              membershipId,
              userId: input.userId,
              role,
              verticalId: row.vertical_id === null || row.vertical_id === undefined ? null : String(row.vertical_id),
            },
          });
          await cleanupOrphanedVerticalScopes(
            exec,
            input.companyId,
            input.userId,
            row.vertical_id === null || row.vertical_id === undefined ? null : String(row.vertical_id),
          );
          await enqueueSsoRevocationEvents(exec, [
            {
              companyId: input.companyId,
              userId: input.userId,
              verticalId:
                row.vertical_id === null || row.vertical_id === undefined ? null : String(row.vertical_id),
              role,
              eventType: "role.revoked",
              occurredAt: timestamp,
              payload: { actorId },
            },
          ]);
        }
        for (const role of roles) {
          const owner = verticalRoleOwners.get(role);
          const verticalId = owner?.verticalId ?? null;
          const existingRow = existingByRole.get(role);
          if (existingRow) {
            if (existingRow.revoked_at !== null && existingRow.revoked_at !== undefined) {
              const membershipId = String(existingRow.id);
              await exec.execute(
                `UPDATE company_memberships SET vertical_id = ${p(1)}, assigned_by = ${p(2)}, revoked_at = NULL, revoked_by = NULL, version = version + 1 WHERE id = ${p(3)}`,
                [verticalId, actorId, membershipId] as never[],
              );
              // Reactivation intentionally does NOT restore historical scopes.
              await appendRoleAuditEvent(exec, {
                companyId: input.companyId,
                actorId,
                eventType: "role.reactivated",
                objId: membershipId,
                summary: {
                  membershipId,
                  userId: input.userId,
                  role,
                  verticalId,
                  historicalScopesRestored: false,
                },
              });
            }
            continue;
          }
          const membershipId = newId();
          const values = [
            membershipId,
            input.companyId,
            input.userId,
            role,
            verticalId,
            actorId,
            null,
            null,
            null,
            1,
            timestamp,
          ];
          const marks = values.map((_, index) => p(index + 1)).join(", ");
          await exec.execute(
            `INSERT INTO company_memberships (id, company_id, user_id, role, vertical_id, assigned_by, revoked_at, revoked_by, policy_json, version, created_at) VALUES (${marks})`,
            values as never[],
          );
          await appendRoleAuditEvent(exec, {
            companyId: input.companyId,
            actorId,
            eventType: "role.assigned",
            objId: membershipId,
            summary: { membershipId, userId: input.userId, role, verticalId },
          });
        }
      });
      await deliverQueuedSsoRevocations();
      return { roles };
    },
    async registerVerticalPolicy(verticalId, rbac) {
      if (!/^[a-z][a-z0-9-]{1,31}$/.test(verticalId)) {
        throw new AccountingError("E_CLI_ARGS", `invalid vertical id "${verticalId}"`);
      }
      if (verticalPolicies.has(verticalId)) {
        throw new AccountingError("E_CLI_ARGS", `vertical policy "${verticalId}" is already registered`);
      }
      const actionRe = new RegExp(`^${verticalId}:[a-z0-9_]+(:[a-z0-9_]+)?$`);
      const actions = new Set<string>();
      for (const action of rbac.actions ?? []) {
        if (typeof action !== "string" || !actionRe.test(action)) {
          throw new AccountingError("E_CLI_ARGS", `invalid vertical action "${String(action)}" for "${verticalId}"`);
        }
        if (actions.has(action)) throw new AccountingError("E_CLI_ARGS", `duplicate vertical action "${action}"`);
        actions.add(action);
      }
      const roleMap = new Map<string, VerticalRolePolicy>();
      for (const role of rbac.roles ?? []) {
        if (!/^[a-z][a-z0-9_]{1,63}$/.test(role.id) || ACCOUNTING_ROLE_SET.has(role.id)) {
          throw new AccountingError("E_CLI_ARGS", `invalid or reserved vertical role id "${role.id}"`);
        }
        if (verticalRoleOwners.has(role.id)) {
          throw new AccountingError("E_CLI_ARGS", `duplicate vertical role id "${role.id}"`);
        }
        if (role.audience !== "internal" && role.audience !== "portal") {
          throw new AccountingError("E_CLI_ARGS", `vertical role "${role.id}" has invalid audience`);
        }
        for (const action of role.actions ?? []) {
          if (!actions.has(action)) {
            throw new AccountingError(
              "E_CLI_ARGS",
              `vertical role "${role.id}" references undeclared action "${action}"`,
            );
          }
        }
        for (const action of role.mfaStepUpActions ?? []) {
          if (!actions.has(action)) {
            throw new AccountingError(
              "E_CLI_ARGS",
              `vertical role "${role.id}" mfaStepUpActions references undeclared action "${action}"`,
            );
          }
        }
        roleMap.set(role.id, {
          ...role,
          actions: Object.freeze([...role.actions]),
          ...(role.mfaStepUpActions ? { mfaStepUpActions: Object.freeze([...role.mfaStepUpActions]) } : {}),
        });
      }
      const requiredScopeKeys = new Set<string>();
      for (const field of rbac.userScopeFields ?? []) {
        if (field && typeof field.key === "string" && field.required === true) {
          requiredScopeKeys.add(field.key);
        }
      }
      verticalPolicies.set(verticalId, {
        actions,
        roles: roleMap,
        requiredScopeKeys: Object.freeze(new Set([...requiredScopeKeys])),
      });
      for (const role of roleMap.values()) {
        verticalRoleOwners.set(role.id, { verticalId, role });
      }
    },
    hasVerticalPolicy(verticalId) {
      return verticalPolicies.has(verticalId);
    },
    roleAudience,
    isPortalOnly,
    async authorizeVertical(input) {
      const verticalPolicy = verticalPolicies.get(input.verticalId);
      const userId = input.userId ?? input.principal?.id ?? input.principal?.userId;
      if (!verticalPolicy || !userId) {
        throw new AccountingError("E_AUTH_DENIED", "vertical authorization denied", {
          verticalId: input.verticalId,
          action: input.action,
        });
      }
      let verticalEnabled: boolean | undefined = input.verticalEnabled;
      if (verticalEnabled === false) {
        throw new AccountingError("E_AUTH_DENIED", "vertical is not enabled for this company", {
          verticalId: input.verticalId,
        });
      }
      const authExecutor: StoreExecutor = input.executor ?? options.driver;
      if (verticalEnabled === undefined) {
        try {
          const rows = await authExecutor.query(
            `SELECT enabled_modules_json FROM companies WHERE id = ${ph(1)} LIMIT 1`,
            [input.companyId],
          );
          if (!rows[0]) {
            verticalEnabled = false;
          } else {
            let parsed: unknown = rows[0].enabled_modules_json;
            if (typeof parsed === "string") {
              try {
                parsed = parsed.trim() === "" ? {} : JSON.parse(parsed);
              } catch {
                parsed = {};
              }
            }
            const map =
              parsed && typeof parsed === "object" && !Array.isArray(parsed)
                ? (parsed as Record<string, unknown>).verticals
                : undefined;
            verticalEnabled =
              Boolean(map && typeof map === "object" && !Array.isArray(map)) &&
              (map as Record<string, unknown>)[input.verticalId] === true;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/no such table|does not exist|undefined table/i.test(message)) {
            // Auth-only schemas without a companies table keep caller/module
            // semantics; verticalEnabled remains undefined as initialized.
          } else {
            // Fail closed on any unexpected database error while checking enablement.
            verticalEnabled = false;
          }
        }
      }
      if (verticalEnabled === false) {
        throw new AccountingError("E_AUTH_DENIED", "vertical is not enabled for this company", {
          verticalId: input.verticalId,
        });
      }
      const memberships: Array<{
        id: string;
        role: string;
        verticalId: string | null;
        revokedAt: string | null;
        scopes?:
          | Readonly<Record<string, string | readonly string[] | ReadonlySet<string>>>
          | readonly {
              scopeKey?: string;
              scope_key?: string;
              scopeValue?: string;
              scope_value?: string;
            }[];
      }> = [];
      if (input.activeMemberships) {
        for (const entry of input.activeMemberships) {
          const id = String(entry.id ?? entry.membershipId ?? "");
          const role = String(entry.role ?? "");
          const revokedAt = entry.revokedAt ?? entry.revoked_at ?? null;
          if (!id || !role || revokedAt) continue;
          memberships.push({
            id,
            role,
            verticalId:
              entry.verticalId !== undefined
                ? entry.verticalId
                : entry.vertical_id !== undefined
                  ? entry.vertical_id
                  : null,
            revokedAt: null,
            ...(entry.scopes ? { scopes: entry.scopes } : {}),
          });
        }
      } else {
        const rows = input.executor
          ? await activeMembershipsForUserWith(input.executor, userId, input.companyId)
          : await activeMembershipsForUser(userId, input.companyId);
        for (const row of rows) {
          memberships.push({
            id: row.id,
            role: row.role,
            verticalId: row.verticalId,
            revokedAt: row.revokedAt,
          });
        }
      }
      const dbScopes = new Map<string, Map<string, Set<string>>>();
      try {
        const rows = await authExecutor.query(
          `SELECT membership_id, scope_key, scope_value FROM user_role_scopes WHERE company_id = ${ph(1)} AND user_id = ${ph(2)} AND vertical_id = ${ph(3)}`,
          [input.companyId, userId, input.verticalId],
        );
        for (const row of rows) {
          const membershipId = String(row.membership_id);
          const key = String(row.scope_key);
          const value = String(row.scope_value);
          const map = dbScopes.get(membershipId) ?? new Map<string, Set<string>>();
          const set = map.get(key) ?? new Set<string>();
          set.add(value);
          map.set(key, set);
          dbScopes.set(membershipId, map);
        }
      } catch {
        // table may not exist in pre-migration direct-auth tests
      }
      const mfaOk =
        input.mfaState?.verified === true ||
        input.mfaState?.mfaVerified === true ||
        input.mfaState?.mfaAuthenticated === true;
      const activeRoleNames = memberships.map((entry) => entry.role);
      const requestedByKey = new Map<string, string[]>();
      for (const [key, raw] of Object.entries(input.resourceScope ?? {})) {
        if (raw === undefined || raw === null) continue;
        const values: string[] = [];
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (item !== undefined && item !== null) values.push(String(item));
          }
        } else if (raw instanceof Set) {
          for (const item of raw) {
            if (item !== undefined && item !== null) values.push(String(item));
          }
        } else {
          values.push(String(raw));
        }
        if (values.length > 0) requestedByKey.set(key, [...new Set(values)]);
      }
      for (const membership of memberships) {
        if (membership.verticalId !== input.verticalId) continue;
        const role = verticalPolicy.roles.get(membership.role);
        if (!role || !role.actions.includes(input.action)) continue;
        const sodConflict = (role.sodPairs ?? []).some(([left, right]) => {
          const peer = left === membership.role ? right : right === membership.role ? left : null;
          return peer !== null && activeRoleNames.includes(peer);
        });
        if (sodConflict) continue;
        if ((role.mfaStepUpActions ?? []).includes(input.action) && !mfaOk) {
          throw new AccountingError(
            "E_MFA_REQUIRED",
            `action "${input.action}" requires MFA step-up for role "${membership.role}"`,
          );
        }
        if (!role.unscopedInternal) {
          const scopes = new Map<string, Set<string>>();
          for (const [key, set] of dbScopes.get(membership.id) ?? []) {
            scopes.set(key, new Set(set));
          }
          if (membership.scopes && !(membership.scopes instanceof Array)) {
            for (const [key, raw] of Object.entries(membership.scopes)) {
              const set = scopes.get(key) ?? new Set<string>();
              if (typeof raw === "string") set.add(raw);
              else if (Array.isArray(raw) || raw instanceof Set) {
                for (const item of raw as Iterable<unknown>) {
                  if (item !== undefined && item !== null) set.add(String(item));
                }
              } else if (raw !== undefined && raw !== null) set.add(String(raw));
              scopes.set(key, set);
            }
          } else if (Array.isArray(membership.scopes)) {
            for (const entry of membership.scopes) {
              const key = entry.scopeKey ?? entry.scope_key;
              const value = entry.scopeValue ?? entry.scope_value;
              if (key !== undefined && value !== undefined) {
                const set = scopes.get(String(key)) ?? new Set<string>();
                set.add(String(value));
                scopes.set(String(key), set);
              }
            }
          }
          // All declared required scope keys must be present in resourceScope
          // and held by this exact authorizing membership.
          let missingRequired = false;
          for (const requiredKey of verticalPolicy.requiredScopeKeys) {
            const requestedValues = requestedByKey.get(requiredKey);
            if (!requestedValues || requestedValues.length === 0) {
              missingRequired = true;
              break;
            }
            const allowedValues = scopes.get(requiredKey);
            if (!allowedValues || requestedValues.some((value) => !allowedValues.has(value))) {
              missingRequired = true;
              break;
            }
          }
          if (missingRequired) continue;
          let scopeMatches = true;
          for (const [key, requestedValues] of requestedByKey) {
            const allowedValues = scopes.get(key);
            if (!allowedValues || requestedValues.some((value) => !allowedValues.has(value))) {
              scopeMatches = false;
              break;
            }
          }
          if (!scopeMatches) continue;
        }
        return;
      }
      throw new AccountingError("E_AUTH_DENIED", `vertical action "${input.action}" is not authorized`, {
        verticalId: input.verticalId,
        action: input.action,
        companyId: input.companyId,
      });
    },    rolesFor,
    getUser,
    membershipsForUser,
    activeMembershipsForUser,
    mfaRequirement,
    async authorize(identity, action, context) {
      const decision = await service.evaluate(identity, action, context);
      if (!decision.allowed) {
        throw new AccountingError("E_AUTH_DENIED", decision.reason, {
          action,
          companyId: context?.companyId ?? null,
        });
      }
    },
    async can(identity, action, context) {
      return (await service.evaluate(identity, action, context)).allowed;
    },
    async evaluate(identity, action, context) {
      const resolved = await identityWithRoles(identity, context);
      if (action === "gl:service_post" || action === "gl:service_read" || action.startsWith("gl:service_")) {
        return {
          allowed: false,
          reason: `action "${action}" is reserved for authenticated service principals`,
        };
      }
      const colon = action.indexOf(":");
      if (colon > 0) {
        const verticalId = action.slice(0, colon);
        const verticalPolicy = verticalPolicies.get(verticalId);
        if (verticalPolicy && verticalPolicy.actions.has(action)) {
          const roles = context?.companyId
            ? resolved.companyRoles?.[context.companyId] ?? resolved.roles ?? []
            : resolved.roles ?? [];
          const allowed = roles.some((roleName) => {
            const role = verticalPolicy.roles.get(roleName);
            return Boolean(role && role.actions.includes(action));
          });
          return {
            allowed,
            reason: allowed
              ? `allowed by registered vertical role for ${verticalId}`
              : `no active vertical role grants "${action}"`,
          };
        }
      }
      const decision = policy.evaluate(resolved, action, undefined, context);
      return { allowed: decision.allowed, reason: decision.reason };
    },
    async enrollMfa(token) {
      try {
        const session = await requireSession(token);
        const user = await findUserById(session.identity.id);
        if (!user) throw new AccountingError("E_AUTH_UNAUTHENTICATED", "User not found");
        // Verify key configuration fail-closed before generating secrets.
        mfaKeyRing();
        const existing = await readMfa(user.id);
        if (existing.enabled) throw new AccountingError("E_CONFLICT", "MFA is already enabled");
        const enrollment = (state.createTotpEnrollment as (opts: { accountName: string; issuer?: string }) => { secret: string; otpauthUri: string })({
          accountName: user.email,
          issuer,
        });
        const recovery = (state.generateRecoveryCodes as (count: number) => { codes: string[]; hashes: string[] })(
          recoveryCodeCount,
        );
        await writeMfa(
          user.id,
          false,
          { pendingSecret: enrollment.secret },
          recovery.hashes,
          null,
          null,
        );
        return {
          secret: enrollment.secret,
          otpauthUri: enrollment.otpauthUri,
          recoveryCodes: recovery.codes,
        };
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async confirmMfa(token, code) {
      try {
        const session = await requireSession(token);
        const user = await findUserById(session.identity.id);
        if (!user) throw new AccountingError("E_AUTH_UNAUTHENTICATED", "User not found");
        const timestamp = now();
        let verifiedAt = "";
        await options.driver.withTransaction(async (tx) => {
          const exec = tx as unknown as ExecutorLike;
          await lockUserRow(exec, user.id);
          const existing = await readMfaWith(exec, user.id);
          const pending = existing.state.pendingSecret;
          if (!pending) throw new AccountingError("E_MFA_INVALID", "No pending MFA enrollment");
          const counter = (state.verifyTotpCounter as (secret: string, code: string, opts?: { time?: number }) => number | null)(
            pending,
            String(code ?? "").trim(),
            { time: timestamp },
          );
          if (counter === null) throw new AccountingError("E_MFA_INVALID", "Invalid MFA code");
          verifiedAt = new Date(timestamp).toISOString();
          await writeMfaWith(
            exec,
            user.id,
            true,
            { secret: pending, lastCounter: counter },
            existing.recoveryHashes,
            verifiedAt,
            verifiedAt,
          );
        });
        // Revoke sibling sessions so pre-MFA sessions cannot survive enrollment.
        await revokeSessions(user.id, token);
        const raw = await requireSession(token);
        await sessionStore.set(token, {
          ...raw,
          mfaVerified: true,
          mfaAuthenticated: true,
          mfaVerifiedAt: timestamp,
          mfaMethod: "totp",
        } as never);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async verifyMfa(token, code, verifyOptions = {}) {
      try {
        const session = await requireSession(token);
        const user = await findUserById(session.identity.id);
        if (!user) throw new AccountingError("E_AUTH_UNAUTHENTICATED", "User not found");
        const timestamp = verifyOptions.time ?? now();
        const trimmed = String(code ?? "").trim();
        const method =
          verifyOptions.method ??
          (/^\d{6}$/.test(trimmed) ? "totp" : "recovery");
        try {
          await options.driver.withTransaction(async (tx) => {
            const exec = tx as unknown as ExecutorLike;
            await lockUserRow(exec, user.id);
            const mfaInfo = await readMfaWith(exec, user.id);
            if (!mfaInfo.enabled) throw new AccountingError("E_MFA_INVALID", "MFA is not enabled");
            const checked = verifyMfaCode(mfaInfo, trimmed, method, timestamp);
            if (!checked.ok) throw new AccountingError("E_MFA_INVALID", "Invalid MFA code");
            await writeMfaWith(
              exec,
              user.id,
              true,
              checked.nextState,
              checked.nextRecovery,
              mfaInfo.row?.enrolled_at == null ? null : String(mfaInfo.row.enrolled_at),
              new Date(timestamp).toISOString(),
            );
          });
        } catch (error) {
          if (error instanceof AccountingError && error.code === "E_MFA_INVALID") {
            const failures = (mfaFailureCounts.get(token) ?? 0) + 1;
            if (failures >= 5) {
              mfaFailureCounts.delete(token);
              await sessionStore.delete(token);
              throw new AccountingError(
                "E_AUTH_UNAUTHENTICATED",
                "too many failed MFA attempts; session revoked",
              );
            }
            mfaFailureCounts.set(token, failures);
          }
          throw error;
        }
        mfaFailureCounts.delete(token);
        const newToken = randomUUID();
        const raw = await requireSession(token);
        await sessionStore.set(newToken, {
          ...raw,
          token: newToken,
          mfaVerified: true,
          mfaAuthenticated: true,
          mfaVerifiedAt: timestamp,
          mfaMethod: method,
        } as never);
        await sessionStore.delete(token);
        return { token: newToken };
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async disableMfa(token, code) {
      try {
        const session = await requireSession(token);
        const user = await findUserById(session.identity.id);
        if (!user) throw new AccountingError("E_AUTH_UNAUTHENTICATED", "User not found");
        const timestamp = now();
        const trimmed = String(code ?? "").trim();
        const method = /^\d{6}$/.test(trimmed) ? "totp" : "recovery";
        await options.driver.withTransaction(async (tx) => {
          const exec = tx as unknown as ExecutorLike;
          await lockUserRow(exec, user.id);
          const mfaInfo = await readMfaWith(exec, user.id);
          if (!mfaInfo.enabled) throw new AccountingError("E_MFA_INVALID", "MFA is not enabled");
          const checked = verifyMfaCode(mfaInfo, trimmed, method, timestamp);
          if (!checked.ok) throw new AccountingError("E_MFA_INVALID", "Invalid MFA code");
          await writeMfaWith(exec, user.id, false, {}, [], null, null);
        });
        await revokeSessions(user.id, token);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async changePassword(token, currentPassword, newPassword) {
      try {
        validatePassword(newPassword);
        if (typeof currentPassword !== "string" || currentPassword.length === 0) {
          throw new AccountingError("E_CLI_ARGS", "Current password is required", { field: "currentPassword" });
        }
        if (currentPassword === newPassword) {
          throw new AccountingError(
            "E_CLI_ARGS",
            "New password must differ from the current password",
            { field: "newPassword" },
          );
        }
        const session = await requireSession(token);
        if (session.mfaVerified === false) {
          throw new AccountingError("E_MFA_REQUIRED", "MFA verification is required before changing the password");
        }
        const user = await findUserById(session.identity.id);
        if (!user || user.status !== "active") {
          throw new AccountingError("E_AUTH_UNAUTHENTICATED", "invalid or expired session");
        }
        if (!(await verifyPassword(currentPassword, user.password_hash))) {
          throw new AccountingError("E_AUTH_UNAUTHENTICATED", "Current password is invalid");
        }
        const passwordHash = await hashPassword(newPassword);
        const timestamp = new Date(now()).toISOString();
        await options.driver.execute(
          `UPDATE users SET password_hash = ${ph(1)}, version = version + 1, updated_at = ${ph(2)} WHERE id = ${ph(3)}`,
          [passwordHash, timestamp, user.id] as never[],
        );
        // Keep this session active; sign out every other session for the account.
        await revokeSessions(user.id, token);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    isMfaEnabled(userId) {
      return mfaEnabledCache.get(userId) === true;
    },
    async listUsers(companyId) {
      const users = await options.driver.query(
        "SELECT id, email, display_name, is_system_admin, status FROM users ORDER BY email",
      );
      const memberships = companyId
        ? await options.driver.query(
            `SELECT user_id, role FROM company_memberships WHERE company_id = ${ph(1)} AND revoked_at IS NULL ORDER BY role`,
            [companyId],
          )
        : await options.driver.query(
            "SELECT user_id, role FROM company_memberships WHERE revoked_at IS NULL ORDER BY role",
          );
      const rolesByUser = new Map<string, Set<string>>();
      for (const row of memberships) {
        const userId = String(row.user_id);
        const set = rolesByUser.get(userId) ?? new Set<string>();
        set.add(String(row.role));
        rolesByUser.set(userId, set);
      }
      const scopedIds = companyId ? new Set(rolesByUser.keys()) : null;
      const summaries: UserSummary[] = [];
      for (const row of users) {
        const userId = String(row.id);
        if (scopedIds && !scopedIds.has(userId)) continue;
        const roleSet = new Set(rolesByUser.get(userId) ?? []);
        const isSystemAdmin = readBool(row.is_system_admin);
        if (isSystemAdmin) roleSet.add("system_admin");
        summaries.push({
          id: userId,
          email: String(row.email),
          displayName: String(row.display_name ?? ""),
          isSystemAdmin,
          status: String(row.status ?? "active"),
          roles: [...roleSet].sort(),
          mfaEnabled: mfaEnabledCache.get(userId) === true,
        });
      }
      return summaries;
    },
    async createUser(email, password, displayName) {
      try {
        const user = await createUserRecord(email, password, displayName);
        return {
          id: user.id,
          email: user.email,
          displayName: user.display_name,
          isSystemAdmin: false,
          status: user.status,
          roles: [],
          mfaEnabled: false,
        };
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async setUserStatus(userId, status) {
      if (!["active", "locked", "disabled"].includes(status)) {
        throw new AccountingError("E_CLI_ARGS", `invalid user status "${String(status)}"`);
      }
      const timestamp = new Date(now()).toISOString();
      await options.driver.execute(
        `UPDATE users SET status = ${ph(1)}, version = version + 1, updated_at = ${ph(2)} WHERE id = ${ph(3)}`,
        [status, timestamp, userId] as never[],
      );
      if (status !== "active") {
        await revokeSessions(userId);
        await options.driver.withTransaction(async (tx) => {
          await enqueueUserMembershipRevocations(
            tx as unknown as ExecutorLike,
            userId,
            "user.revoked",
            timestamp,
            null,
          );
        });
        await deliverQueuedSsoRevocations();
      }
    },
    async setUserSystemAdmin(userId, isSystemAdmin) {
      const timestamp = new Date(now()).toISOString();
      await options.driver.execute(
        `UPDATE users SET is_system_admin = ${ph(1)}, version = version + 1, updated_at = ${ph(2)} WHERE id = ${ph(3)}`,
        [boolParam(options.driver, isSystemAdmin), timestamp, userId] as never[],
      );
    },
    async revokeUserSessions(userId, exceptToken) {
      await revokeSessions(userId, exceptToken);
      const timestamp = new Date(now()).toISOString();
      await options.driver.withTransaction(async (tx) => {
        await enqueueUserMembershipRevocations(
          tx as unknown as ExecutorLike,
          userId,
          "session.revoked",
          timestamp,
          null,
        );
      });
      await deliverQueuedSsoRevocations();
    },
    async createServicePrincipal(input) {
      const companyId = String(input.companyId ?? "").trim();
      if (!companyId) throw new AccountingError("E_CLI_ARGS", "companyId is required");
      const name = String(input.name ?? "").trim();
      if (!name || name.length > 200) {
        throw new AccountingError("E_CLI_ARGS", "name is required (max 200 characters)");
      }
      const allowedVerticalIds = validateServiceVerticalIds(input.allowedVerticalIds);
      const expiresAt = serviceExpiry(input.expiresAt);
      const actorId = input.actorId ?? null;
      const id = newId();
      const keyId = randomBytes(12).toString("hex");
      const secret = randomBytes(32).toString("base64url");
      const secretHash = await hashServiceSecret(secret);
      const timestamp = new Date(now()).toISOString();
      await options.driver.withTransaction(async (tx) => {
        const exec = tx as unknown as ExecutorLike;
        const p = phFor(exec);
        const values = [
          id,
          companyId,
          name,
          keyId,
          secretHash,
          JSON.stringify(allowedVerticalIds),
          "active",
          null,
          expiresAt,
          actorId,
          timestamp,
          null,
          null,
        ];
        const marks = values.map((_, index) => p(index + 1)).join(", ");
        await exec.execute(
          `INSERT INTO service_principals (id, company_id, name, key_id, secret_hash, allowed_vertical_ids_json, status, rotated_from_id, expires_at, created_by, created_at, revoked_at, revoked_by) VALUES (${marks})`,
          values as never[],
        );
        await appendRoleAuditEvent(exec, {
          companyId,
          actorId,
          eventType: "service_principal.created",
          objType: "service_principal",
          objId: id,
          summary: { id, keyId, allowedVerticalIds, expiresAt },
        });
      });
      return { id, keyId, secret, allowedVerticalIds, companyId };
    },
    async rotateServicePrincipalSecret(input) {
      const companyId = String(input.companyId ?? "").trim();
      const id = String(input.id ?? "").trim();
      const actorId = input.actorId ?? null;
      const timestamp = new Date(now()).toISOString();
      const keyId = randomBytes(12).toString("hex");
      const secret = randomBytes(32).toString("base64url");
      const secretHash = await hashServiceSecret(secret);
      let oldKeyId: string | null = null;
      await options.driver.withTransaction(async (tx) => {
        const exec = tx as unknown as ExecutorLike;
        const p = phFor(exec);
        const rows = await exec.query(
          `SELECT id, key_id, status, expires_at FROM service_principals WHERE id = ${p(1)} AND company_id = ${p(2)} LIMIT 1`,
          [id, companyId] as never[],
        );
        const row = rows[0];
        if (!row) throw new AccountingError("E_NOT_FOUND", "service principal not found");
        if (String(row.status) === "revoked") {
          throw new AccountingError("E_CONFLICT", "cannot rotate a revoked service principal");
        }
        oldKeyId = String(row.key_id);
        const nextExpiry = input.expiresAt !== undefined ? serviceExpiry(input.expiresAt) : row.expires_at == null ? null : String(row.expires_at);
        await exec.execute(
          `UPDATE service_principals SET key_id = ${p(1)}, secret_hash = ${p(2)}, rotated_from_id = ${p(3)}, expires_at = ${p(4)} WHERE id = ${p(5)} AND company_id = ${p(6)}`,
          [keyId, secretHash, oldKeyId, nextExpiry, id, companyId] as never[],
        );
        await appendRoleAuditEvent(exec, {
          companyId,
          actorId,
          eventType: "service_principal.rotated",
          objType: "service_principal",
          objId: id,
          summary: { id, keyId, previousKeyId: oldKeyId, expiresAt: nextExpiry },
        });
      });
      return { id, keyId, secret };
    },
    async revokeServicePrincipal(input) {
      const companyId = String(input.companyId ?? "").trim();
      const id = String(input.id ?? "").trim();
      const actorId = input.actorId ?? null;
      const timestamp = new Date(now()).toISOString();
      await options.driver.withTransaction(async (tx) => {
        const exec = tx as unknown as ExecutorLike;
        const p = phFor(exec);
        const rows = await exec.query(
          `SELECT id, status, key_id FROM service_principals WHERE id = ${p(1)} AND company_id = ${p(2)} LIMIT 1`,
          [id, companyId] as never[],
        );
        const row = rows[0];
        if (!row) throw new AccountingError("E_NOT_FOUND", "service principal not found");
        if (String(row.status) === "revoked") return;
        await exec.execute(
          `UPDATE service_principals SET status = 'revoked', revoked_at = ${p(1)}, revoked_by = ${p(2)} WHERE id = ${p(3)} AND company_id = ${p(4)} AND status = 'active'`,
          [timestamp, actorId, id, companyId] as never[],
        );
        await appendRoleAuditEvent(exec, {
          companyId,
          actorId,
          eventType: "service_principal.revoked",
          objType: "service_principal",
          objId: id,
          summary: { id, keyId: String(row.key_id ?? ""), revokedAt: timestamp },
        });
      });
    },
    async authenticateServicePrincipal(bearerToken) {
      const raw = typeof bearerToken === "string" ? bearerToken.trim() : "";
      const token = raw.replace(/^Bearer\s+/i, "").trim();
      const match = new RegExp(`^${SERVICE_SECRET_PREFIX}([^.]*)\\.(.+)$`).exec(token);
      const keyId = match?.[1] ?? "";
      const secret = match?.[2] ?? "";
      if (!match || !SERVICE_KEY_ID_RE.test(keyId) || !SERVICE_SECRET_RE.test(secret)) {
        await verifyServiceSecret(secret || "invalid", DUMMY_SERVICE_SECRET_HASH);
        throw new AccountingError("E_SERVICE_AUTH_FAILED", "invalid service principal credentials");
      }
      const rows = await options.driver.query(
        `SELECT id, company_id, name, key_id, secret_hash, allowed_vertical_ids_json, status, expires_at FROM service_principals WHERE key_id = ${ph(1)} LIMIT 1`,
        [keyId],
      );
      const row = rows[0];
      if (!row) {
        await verifyServiceSecret(secret, DUMMY_SERVICE_SECRET_HASH);
        throw new AccountingError("E_SERVICE_AUTH_FAILED", "invalid service principal credentials");
      }
      const storedHash = String(row.secret_hash ?? "");
      const secretOk = await verifyServiceSecret(secret, storedHash || DUMMY_SERVICE_SECRET_HASH);
      if (!secretOk || String(row.status ?? "") !== "active") {
        throw new AccountingError("E_SERVICE_AUTH_FAILED", "invalid service principal credentials");
      }
      if (row.expires_at !== null && row.expires_at !== undefined && String(row.expires_at) !== "") {
        const expiry = Date.parse(String(row.expires_at));
        if (!Number.isFinite(expiry) || expiry <= now()) {
          throw new AccountingError("E_SERVICE_AUTH_FAILED", "service principal credential has expired");
        }
      }
      const allowedVerticalIds = parseAllowedVerticalIds(row.allowed_vertical_ids_json);
      return {
        id: String(row.id),
        companyId: String(row.company_id),
        name: String(row.name),
        keyId: String(row.key_id),
        allowedVerticalIds,
        ...(row.expires_at ? { expiresAt: String(row.expires_at) } : {}),
      };
    },
    async listServicePrincipals(companyId) {
      const rows = await options.driver.query(
        `SELECT id, company_id, name, key_id, allowed_vertical_ids_json, status, rotated_from_id, expires_at, created_by, created_at, revoked_at, revoked_by FROM service_principals WHERE company_id = ${ph(1)} ORDER BY name, id`,
        [companyId],
      );
      return rows.map((row) => ({
        id: String(row.id),
        companyId: String(row.company_id),
        name: String(row.name),
        keyId: String(row.key_id),
        allowedVerticalIds: parseAllowedVerticalIds(row.allowed_vertical_ids_json),
        status: String(row.status) === "revoked" ? "revoked" : "active",
        rotatedFromId: row.rotated_from_id == null ? null : String(row.rotated_from_id),
        expiresAt: row.expires_at == null ? null : String(row.expires_at),
        createdAt: String(row.created_at),
        createdBy: row.created_by == null ? null : String(row.created_by),
        revokedAt: row.revoked_at == null ? null : String(row.revoked_at),
        revokedBy: row.revoked_by == null ? null : String(row.revoked_by),
      }));
    },
  };
  return service;
}
