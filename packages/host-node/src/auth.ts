// SPDX-License-Identifier: MIT
// Opt-in auth, TOTP MFA, hierarchical RBAC + separation-of-duties policy, and
// durable SQL-backed users/sessions backed by @shing.wong/sure-state 0.2.0.
// The dependency is loaded lazily inside the factory.

import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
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
  | "agent_scoped";

const ACCOUNTING_ROLE_SET = new Set<string>([
  "system_admin",
  "company_owner",
  "controller",
  "bookkeeper",
  "ap_ar_clerk",
  "auditor",
  "agent_scoped",
]);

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

export interface AccountingAuth {
  readonly name: string;
  readonly mfaIssuer: string;
  register(email: string, password: string): Promise<{ token: string; identity: RoleIdentity; expiresAt: number; mfaVerified?: boolean }>;
  login(email: string, password: string, mfa?: { code?: string; recoveryCode?: string }): Promise<{ token: string; identity: RoleIdentity; expiresAt: number; mfaVerified?: boolean }>;
  logout(token: string): Promise<void>;
  getSession(token: string): Promise<{ identity: RoleIdentity; expiresAt: number; mfaVerified?: boolean } | null>;
  assignRole(input: { companyId: string; userId: string; role: AccountingRole; policy?: unknown; id?: string }): Promise<{ id: string }>;
  rolesFor(userId: string, companyId: string): Promise<string[]>;
  authorize(identity: RoleIdentity, action: string, context?: AuthorizationContext): Promise<void>;
  can(identity: RoleIdentity, action: string, context?: AuthorizationContext): Promise<boolean>;
  evaluate(identity: RoleIdentity, action: string, context?: AuthorizationContext): Promise<{ allowed: boolean; reason: string }>;
  enrollMfa(token: string): Promise<{ secret: string; otpauthUri: string; recoveryCodes: string[] }>;
  confirmMfa(token: string, code: string): Promise<void>;
  verifyMfa(token: string, code: string, options?: { method?: "totp" | "recovery"; time?: number }): Promise<void>;
  disableMfa(token: string, code: string): Promise<void>;
  isMfaEnabled(userId: string): boolean;
  listUsers(companyId?: string): Promise<UserSummary[]>;
  createUser(email: string, password: string, displayName?: string): Promise<UserSummary>;
  setUserStatus(userId: string, status: "active" | "locked" | "disabled"): Promise<void>;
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
            ],
          },
        ],
      },
      ap_ar_clerk: {
        inherits: ["auditor"],
        permissions: [
          { action: ["invoice:manage", "bill:manage", "customer:manage", "vendor:manage"] },
          { action: "journal:draft" },
        ],
      },
      bookkeeper: {
        inherits: ["ap_ar_clerk"],
        permissions: [
          { action: "journal:draft" },
          { action: ["journal:read", "account:read", "report:read", "period:read"], creator: "any" },
          { action: ["bank:import", "reconciliation:manage"] },
        ],
      },
      controller: {
        inherits: ["bookkeeper"],
        permissions: [
          { action: ["journal:approve", "journal:post"], creator: "other" },
          { action: ["period:soft-close", "period:hard-close", "period:year-end-close", "period:open", "period:reopen"] },
          { action: ["account:manage", "coa:apply", "report:export", "worm:verify"] },
        ],
      },
      company_owner: {
        inherits: ["controller"],
        permissions: [
          { action: ["company:manage", "user:manage", "role:grant", "policy:set", "worm:configure", "backup:run"] },
        ],
      },
      agent_scoped: {
        permissions: [
          { action: ["journal:read", "account:read", "report:read"] },
          { action: "journal:draft" },
          { action: ["journal:post", "period:hard-close", "worm:configure"], effect: "deny" },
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
    ],
    defaultEffect: "deny",
  });
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, expected] = stored.split(":");
  if (!salt || !expected) return false;
  const actual = scryptSync(password, salt, 64).toString("hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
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

  async function findUserByEmail(email: string): Promise<UserRow | null> {
    const rows = await options.driver.query(
      `SELECT id, email, display_name, password_hash, is_system_admin, status FROM users WHERE email = ${ph(1)}`,
      [email],
    );
    return (rows[0] as unknown as UserRow | undefined) ?? null;
  }

  async function findUserById(id: string): Promise<UserRow | null> {
    const rows = await options.driver.query(
      `SELECT id, email, display_name, password_hash, is_system_admin, status FROM users WHERE id = ${ph(1)}`,
      [id],
    );
    return (rows[0] as unknown as UserRow | undefined) ?? null;
  }

  async function createUserRecord(
    rawEmail: string,
    password: string,
    displayName?: string,
  ): Promise<UserRow> {
    const email = normalizeEmail(rawEmail);
    validatePassword(password);
    const existing = await findUserByEmail(email);
    if (existing) {
      throw new AccountingError("E_CONFLICT", `email "${email}" is already registered`);
    }
    const id = newId();
    const timestamp = new Date(now()).toISOString();
    const name = (displayName ?? "").trim() || email.split("@")[0] || email;
    const values = [
      id,
      email,
      name,
      hashPassword(password),
      b(false),
      "active",
      1,
      timestamp,
      timestamp,
    ];
    const marks = values.map((_, index) => ph(index + 1)).join(", ");
    await options.driver.execute(
      `INSERT INTO users (id, email, display_name, password_hash, is_system_admin, status, version, created_at, updated_at) VALUES (${marks})`,
      values as never[],
    );
    return {
      id,
      email,
      display_name: name,
      password_hash: values[3] as string,
      is_system_admin: false,
      status: "active",
    };
  }

  async function newSession(user: UserRow, mfaVerified: boolean, mfaMethod?: "totp" | "recovery"): Promise<{ token: string; identity: RoleIdentity; expiresAt: number; mfaVerified: boolean }> {
    const token = randomUUID();
    const timestamp = now();
    const identity: RoleIdentity = {
      id: user.id,
      roles: readBool(user.is_system_admin) ? ["user", "system_admin"] : ["user"],
      metadata: { email: user.email, displayName: user.display_name },
    };
    const session = {
      identity,
      token,
      expiresAt: timestamp + maxAgeMs,
      mfaVerified,
      ...(mfaVerified && mfaMethod
        ? { mfaVerifiedAt: timestamp, mfaMethod }
        : {}),
    };
    await sessionStore.set(token, session as never);
    return { token, identity, expiresAt: session.expiresAt, mfaVerified };
  }

  interface MfaState {
    secret?: string;
    pendingSecret?: string;
    lastCounter?: number;
  }

  async function readMfa(userId: string): Promise<{
    enabled: boolean;
    state: MfaState;
    recoveryHashes: string[];
    row: Record<string, unknown> | null;
  }> {
    const rows = await options.driver.query(
      `SELECT enabled, totp_secret_encrypted, recovery_codes_hash_json, enrolled_at, last_verified_at FROM user_mfa WHERE user_id = ${ph(1)}`,
      [userId],
    );
    const row = rows[0] ?? null;
    if (!row) return { enabled: false, state: {}, recoveryHashes: [], row: null };
    const stateValue = parseJson<MfaState>(row.totp_secret_encrypted, {});
    const recoveryHashes = parseJson<string[]>(row.recovery_codes_hash_json, []);
    return {
      enabled: readBool(row.enabled),
      state: stateValue && typeof stateValue === "object" ? stateValue : {},
      recoveryHashes: Array.isArray(recoveryHashes) ? recoveryHashes : [],
      row,
    };
  }

  async function writeMfa(
    userId: string,
    enabled: boolean,
    secretState: MfaState,
    recoveryHashes: string[],
    enrolledAt: string | null,
    lastVerifiedAt: string | null,
  ): Promise<void> {
    const values = [
      userId,
      b(enabled),
      JSON.stringify(secretState),
      JSON.stringify(recoveryHashes),
      enrolledAt,
      lastVerifiedAt,
    ];
    const marks = values.map((_, index) => ph(index + 1)).join(", ");
    await options.driver.execute(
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
      `SELECT role FROM company_memberships WHERE user_id = ${ph(1)} AND company_id = ${ph(2)} ORDER BY created_at`,
      [userId, companyId],
    );
    return rows.map((row) => String(row.role));
  }

  async function identityWithRoles(identity: RoleIdentity, context?: AuthorizationContext): Promise<RoleIdentity> {
    if (!context?.companyId) return identity;
    const roles = await rolesFor(identity.id, context.companyId);
    const user = await findUserById(identity.id);
    if (user && readBool(user.is_system_admin) && !roles.includes("system_admin")) {
      roles.push("system_admin");
    }
    return {
      ...identity,
      companyRoles: { [context.companyId]: roles },
    };
  }

  function assertRole(role: string): AccountingRole {
    if (!ACCOUNTING_ROLE_SET.has(role)) {
      throw new AccountingError("E_CLI_ARGS", `unknown accounting role "${role}"`, { role });
    }
    return role as AccountingRole;
  }

  async function requireSession(token: string): Promise<{
    identity: RoleIdentity;
    expiresAt: number;
    mfaVerified?: boolean;
    token: string;
  }> {
    const session = await sessionStore.get(token);
    if (!session) throw new AccountingError("E_AUTH_UNAUTHENTICATED", "invalid or expired session");
    if (session.expiresAt <= now()) {
      await sessionStore.delete(token);
      throw new AccountingError("E_AUTH_UNAUTHENTICATED", "invalid or expired session");
    }
    return session as never;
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
    async login(email, password, mfa = {}) {
      try {
        const normalized = normalizeEmail(email);
        const user = await findUserByEmail(normalized);
        if (!user || !verifyPassword(password ?? "", user.password_hash)) {
          throw new AccountingError("E_AUTH_UNAUTHENTICATED", "Invalid credentials");
        }
        if (user.status !== "active") {
          throw new AccountingError("E_AUTH_UNAUTHENTICATED", `User account is ${user.status}`);
        }
        const mfaInfo = await readMfa(user.id);
        let mfaVerified = true;
        let method: "totp" | "recovery" | undefined;
        if (mfaInfo.enabled) {
          mfaVerified = false;
          const timestamp = now();
          if (mfa.code !== undefined && mfa.code !== "") {
            const checked = verifyMfaCode(mfaInfo, mfa.code, "totp", timestamp);
            if (!checked.ok) throw new AccountingError("E_MFA_INVALID", "Invalid MFA code");
            await writeMfa(
              user.id,
              true,
              checked.nextState,
              checked.nextRecovery,
              mfaInfo.row?.enrolled_at == null ? null : String(mfaInfo.row.enrolled_at),
              new Date(timestamp).toISOString(),
            );
            mfaVerified = true;
            method = "totp";
          } else if (mfa.recoveryCode !== undefined && mfa.recoveryCode !== "") {
            const checked = verifyMfaCode(mfaInfo, mfa.recoveryCode, "recovery", timestamp);
            if (!checked.ok) throw new AccountingError("E_MFA_INVALID", "Invalid MFA code");
            await writeMfa(
              user.id,
              true,
              checked.nextState,
              checked.nextRecovery,
              mfaInfo.row?.enrolled_at == null ? null : String(mfaInfo.row.enrolled_at),
              new Date(timestamp).toISOString(),
            );
            mfaVerified = true;
            method = "recovery";
          }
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
      const session = await sessionStore.get(token);
      if (!session) return null;
      if (session.expiresAt <= now()) {
        await sessionStore.delete(token);
        return null;
      }
      return {
        identity: session.identity as RoleIdentity,
        expiresAt: session.expiresAt,
        ...(session.mfaVerified !== undefined ? { mfaVerified: session.mfaVerified } : {}),
      };
    },
    async assignRole(input) {
      assertRole(input.role);
      const existing = await options.driver.query(
        `SELECT id, version FROM company_memberships WHERE company_id = ${ph(1)} AND user_id = ${ph(2)}`,
        [input.companyId, input.userId],
      );
      if (existing[0]) {
        const id = input.id ?? String(existing[0].id);
        await options.driver.execute(
          `UPDATE company_memberships SET role = ${ph(1)}, policy_json = ${ph(2)}, version = version + 1 WHERE id = ${ph(3)}`,
          [input.role, input.policy === undefined ? null : JSON.stringify(input.policy), String(existing[0].id)] as never[],
        );
        return { id };
      }
      const id = input.id ?? newId();
      const timestamp = new Date(now()).toISOString();
      const values = [
        id,
        input.companyId,
        input.userId,
        input.role,
        input.policy === undefined ? null : JSON.stringify(input.policy),
        1,
        timestamp,
      ];
      const marks = values.map((_, index) => ph(index + 1)).join(", ");
      await options.driver.execute(
        `INSERT INTO company_memberships (id, company_id, user_id, role, policy_json, version, created_at) VALUES (${marks})`,
        values as never[],
      );
      return { id };
    },
    rolesFor,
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
        const existing = await readMfa(user.id);
        const pending = existing.state.pendingSecret;
        if (!pending) throw new AccountingError("E_MFA_INVALID", "No pending MFA enrollment");
        const timestamp = now();
        const counter = (state.verifyTotpCounter as (secret: string, code: string, opts?: { time?: number }) => number | null)(
          pending,
          String(code ?? "").trim(),
          { time: timestamp },
        );
        if (counter === null) throw new AccountingError("E_MFA_INVALID", "Invalid MFA code");
        const verifiedAt = new Date(timestamp).toISOString();
        await writeMfa(
          user.id,
          true,
          { secret: pending, lastCounter: counter },
          existing.recoveryHashes,
          verifiedAt,
          verifiedAt,
        );
        const raw = await requireSession(token);
        await sessionStore.set(token, {
          ...raw,
          mfaVerified: true,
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
        const mfaInfo = await readMfa(user.id);
        if (!mfaInfo.enabled) throw new AccountingError("E_MFA_INVALID", "MFA is not enabled");
        const timestamp = verifyOptions.time ?? now();
        const trimmed = String(code ?? "").trim();
        const method =
          verifyOptions.method ??
          (/^\d{6}$/.test(trimmed) ? "totp" : "recovery");
        const checked = verifyMfaCode(mfaInfo, trimmed, method, timestamp);
        if (!checked.ok) throw new AccountingError("E_MFA_INVALID", "Invalid MFA code");
        await writeMfa(
          user.id,
          true,
          checked.nextState,
          checked.nextRecovery,
          mfaInfo.row?.enrolled_at == null ? null : String(mfaInfo.row.enrolled_at),
          new Date(timestamp).toISOString(),
        );
        await sessionStore.set(token, {
          ...session,
          mfaVerified: true,
          mfaVerifiedAt: timestamp,
          mfaMethod: method,
        } as never);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async disableMfa(token, code) {
      try {
        await service.verifyMfa(token, code);
        const session = await requireSession(token);
        await writeMfa(session.identity.id, false, {}, [], null, null);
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
      const summaries: UserSummary[] = [];
      for (const row of users) {
        const userId = String(row.id);
        const roles = companyId
          ? await rolesFor(userId, companyId)
          : (
              await options.driver.query(
                `SELECT DISTINCT role FROM company_memberships WHERE user_id = ${ph(1)} ORDER BY role`,
                [userId],
              )
            ).map((entry) => String(entry.role));
        summaries.push({
          id: userId,
          email: String(row.email),
          displayName: String(row.display_name ?? ""),
          isSystemAdmin: readBool(row.is_system_admin),
          status: String(row.status ?? "active"),
          roles,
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
    },
  };
  return service;
}
