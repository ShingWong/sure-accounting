// SPDX-License-Identifier: MIT
// Opt-in auth, TOTP MFA, hierarchical RBAC + separation-of-duties policy, and
// SQL-persisted sessions backed by @shing.wong/sure-state 0.2.0. The dependency
// is loaded lazily inside the factory.

import type { StoreDriver } from "@shing.wong/sure-store";
import { AccountingError } from "./errors.js";
import { placeholderFor, placeholderStyleFor, sqlExecutorFor } from "./driver.js";
import { newId } from "./schema.js";

export type AccountingRole =
  | "system_admin"
  | "company_owner"
  | "controller"
  | "bookkeeper"
  | "ap_ar_clerk"
  | "auditor"
  | "agent_scoped";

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

export interface AccountingAuth {
  readonly name: string;
  readonly mfaIssuer: string;
  register(email: string, password: string): Promise<{ token: string; identity: RoleIdentity; expiresAt: number }>;
  login(email: string, password: string, mfa?: { code?: string; recoveryCode?: string }): Promise<{ token: string; identity: RoleIdentity; expiresAt: number }>;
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
          { action: ["journal:read", "account:read", "report:read", "period:read"] },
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

function mapAuthError(error: unknown): AccountingError {
  if (error instanceof AccountingError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (/Invalid MFA|recovery code|TOTP/i.test(message)) {
    return new AccountingError("E_MFA_INVALID", message, undefined, { cause: error });
  }
  if (/Invalid credentials|Session|User not found|Email is required/i.test(message)) {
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
  const auth = state.createSimpleAuth({
    sessions: {
      store: sessionStore,
      ...(options.sessionMaxAgeMs !== undefined ? { maxAgeMs: options.sessionMaxAgeMs } : {}),
    },
    ...(options.now ? { now: options.now } : {}),
    policy,
    mfa: {
      issuer,
      ...(options.recoveryCodeCount !== undefined ? { recoveryCodeCount: options.recoveryCodeCount } : {}),
    },
  });

  const ph = (index: number) => placeholderFor(options.driver, index);

  async function rolesFor(userId: string, companyId: string): Promise<string[]> {
    const rows = await options.driver.query(
      `SELECT role FROM company_memberships WHERE user_id = ${ph(1)} AND company_id = ${ph(2)} ORDER BY created_at`,
      [userId, companyId],
    );
    return rows.map((row) => String(row.role));
  }

  async function identityWithRoles(identity: RoleIdentity, context?: AuthorizationContext): Promise<RoleIdentity> {
    if (!context?.companyId) return identity;
    // Always resolve authoritative roles from company_memberships. Caller-supplied
    // companyRoles are an untrusted cache and must never survive DB revocation.
    const roles = await rolesFor(identity.id, context.companyId);
    return {
      ...identity,
      companyRoles: { [context.companyId]: roles },
    };
  }

  const service: AccountingAuth = {
    get name() {
      return auth.name;
    },
    mfaIssuer: issuer,
    async register(email, password) {
      try {
        const session = await auth.register({ email, password });
        return { token: session.token, identity: session.identity as RoleIdentity, expiresAt: session.expiresAt };
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async login(email, password, mfa = {}) {
      try {
        const credentials: Record<string, string> = { email, password };
        if (mfa.code) credentials.mfaCode = mfa.code;
        if (mfa.recoveryCode) credentials.recoveryCode = mfa.recoveryCode;
        const session = await auth.login(credentials);
        return { token: session.token, identity: session.identity as RoleIdentity, expiresAt: session.expiresAt };
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async logout(token) {
      await auth.logout(token);
    },
    async getSession(token) {
      const session = await auth.getSession(token);
      if (!session) return null;
      return {
        identity: session.identity as RoleIdentity,
        expiresAt: session.expiresAt,
        ...(session.mfaVerified !== undefined ? { mfaVerified: session.mfaVerified } : {}),
      };
    },
    async assignRole(input) {
      const id = input.id ?? newId();
      const timestamp = new Date().toISOString();
      await options.driver.execute(
        `INSERT INTO company_memberships (id, company_id, user_id, role, policy_json, version, created_at) VALUES (${ph(1)}, ${ph(2)}, ${ph(3)}, ${ph(4)}, ${ph(5)}, ${ph(6)}, ${ph(7)})`,
        [
          id,
          input.companyId,
          input.userId,
          input.role,
          input.policy === undefined ? null : JSON.stringify(input.policy),
          1,
          timestamp,
        ],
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
        return await auth.enrollMfa(token);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async confirmMfa(token, code) {
      try {
        await auth.confirmMfa(token, code);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async verifyMfa(token, code, verifyOptions = {}) {
      try {
        await auth.verifyMfa(token, code, verifyOptions);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    async disableMfa(token, code) {
      try {
        await auth.disableMfa(token, code);
      } catch (error) {
        throw mapAuthError(error);
      }
    },
    isMfaEnabled(userId) {
      return auth.isMfaEnabled(userId);
    },
  };
  return service;
}
