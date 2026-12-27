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
import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import { placeholderFor, placeholderStyleFor, sqlExecutorFor } from "./driver.js";
import { boolParam, newId, readBool } from "./schema.js";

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
  getSession(token: string): Promise<{ identity: RoleIdentity; expiresAt: number; mfaVerified?: boolean; mfaAuthenticated?: boolean; mfaMethod?: string } | null>;
  assignRole(input: { companyId: string; userId: string; role: AccountingRole; policy?: unknown; id?: string }): Promise<{ id: string }>;
  setRoles(input: { companyId: string; userId: string; roles: readonly AccountingRole[] }): Promise<{ roles: string[] }>;
  rolesFor(userId: string, companyId: string): Promise<string[]>;
  getUser(userId: string): Promise<UserSummary | null>;
  membershipsForUser(userId: string): Promise<Array<{ companyId: string; roles: string[] }>>;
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
  const primary = process.env.SURE_ACCOUNTING_MFA_KEY;
  if (!primary || primary.trim().length === 0) {
    throw new AccountingError(
      "E_MFA_CONFIG",
      "MFA encryption is not configured: set SURE_ACCOUNTING_MFA_KEY (32 bytes, hex or base64)",
    );
  }
  const keys = [parseMfaKey(primary, "SURE_ACCOUNTING_MFA_KEY")];
  const oldKeys = process.env.SURE_ACCOUNTING_MFA_OLD_KEYS ?? "";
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
      `SELECT role FROM company_memberships WHERE user_id = ${ph(1)} AND company_id = ${ph(2)} ORDER BY role`,
      [userId, companyId],
    );
    return rows.map((row) => String(row.role));
  }

  async function membershipsForUser(
    userId: string,
  ): Promise<Array<{ companyId: string; roles: string[] }>> {
    const rows = await options.driver.query(
      `SELECT company_id, role FROM company_memberships WHERE user_id = ${ph(1)} ORDER BY company_id, role`,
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

  function assertRole(role: string): AccountingRole {
    if (!ACCOUNTING_ROLE_SET.has(role)) {
      throw new AccountingError("E_CLI_ARGS", `unknown accounting role "${role}"`, { role });
    }
    return role as AccountingRole;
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
      if (token) await sessionStore.delete(token);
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
      };
    },
    async assignRole(input) {
      const role = assertRole(input.role);
      const existing = await options.driver.query(
        `SELECT id, role FROM company_memberships WHERE company_id = ${ph(1)} AND user_id = ${ph(2)} ORDER BY created_at`,
        [input.companyId, input.userId],
      );
      const first = existing.length === 1 ? existing[0] : undefined;
      if (first && String(first.role) === role) {
        const id = input.id ?? String(first.id);
        await options.driver.execute(
          `UPDATE company_memberships SET policy_json = ${ph(1)}, version = version + 1 WHERE id = ${ph(2)}`,
          [input.policy === undefined ? null : JSON.stringify(input.policy), id] as never[],
        );
        return { id };
      }
      const id = input.id ?? (first ? String(first.id) : newId());
      const timestamp = new Date(now()).toISOString();
      const values = [
        id,
        input.companyId,
        input.userId,
        role,
        input.policy === undefined ? null : JSON.stringify(input.policy),
        1,
        timestamp,
      ];
      await options.driver.withTransaction(async (tx) => {
        const exec = tx as unknown as ExecutorLike;
        const p = phFor(exec);
        await exec.execute(
          `DELETE FROM company_memberships WHERE company_id = ${p(1)} AND user_id = ${p(2)}`,
          [input.companyId, input.userId] as never[],
        );
        const marks = values.map((_, index) => p(index + 1)).join(", ");
        await exec.execute(
          `INSERT INTO company_memberships (id, company_id, user_id, role, policy_json, version, created_at) VALUES (${marks})`,
          values as never[],
        );
      });
      return { id };
    },
    async setRoles(input) {
      const roles: AccountingRole[] = [];
      for (const item of input.roles) {
        const role = assertRole(String(item ?? "").trim());
        if (!roles.includes(role)) roles.push(role);
      }
      if (roles.length === 0) {
        throw new AccountingError("E_CLI_ARGS", "at least one role is required", { field: "roles" });
      }
      const timestamp = new Date(now()).toISOString();
      await options.driver.withTransaction(async (tx) => {
        const exec = tx as unknown as ExecutorLike;
        const p = phFor(exec);
        const existing = await exec.query(
          `SELECT id, role FROM company_memberships WHERE company_id = ${p(1)} AND user_id = ${p(2)} ORDER BY created_at`,
          [input.companyId, input.userId] as never[],
        );
        const existingRoles = new Set(existing.map((row) => String(row.role)));
        for (const row of existing) {
          if (!roles.includes(String(row.role) as AccountingRole)) {
            await exec.execute(
              `DELETE FROM company_memberships WHERE id = ${p(1)}`,
              [String(row.id)] as never[],
            );
          }
        }
        for (const role of roles) {
          if (existingRoles.has(role)) continue;
          const values = [newId(), input.companyId, input.userId, role, null, 1, timestamp];
          const marks = values.map((_, index) => p(index + 1)).join(", ");
          await exec.execute(
            `INSERT INTO company_memberships (id, company_id, user_id, role, policy_json, version, created_at) VALUES (${marks})`,
            values as never[],
          );
        }
      });
      return { roles };
    },
    rolesFor,
    getUser,
    membershipsForUser,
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
            `SELECT user_id, role FROM company_memberships WHERE company_id = ${ph(1)} ORDER BY role`,
            [companyId],
          )
        : await options.driver.query(
            "SELECT user_id, role FROM company_memberships ORDER BY role",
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
    },
  };
  return service;
}
