// SPDX-License-Identifier: MIT
// Canonical JSON Schema (draft 2020-12) v1 definitions for the accounting
// domain. Exact integers use a decimal-string or safe-integer union; rational
// amounts encode numerator and denominator as int64 values with denom > 0.

export const JSON_SCHEMA_VERSION = "1";

export type JsonSchema = Record<string, unknown>;

const INT64: JsonSchema = {
  $comment:
    "Exact signed 64-bit integer; prefer decimal strings for values above Number.MAX_SAFE_INTEGER.",
  oneOf: [
    { type: "integer" },
    { type: "string", pattern: "^-?(0|[1-9][0-9]*)$" },
  ],
};

function ref(name: string): JsonSchema {
  return { $ref: `#/$defs/${name}` };
}

function obj(properties: Record<string, JsonSchema>, required: string[]): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    required,
    properties,
  };
}

const defs: Record<string, JsonSchema> = {
  int64: INT64,
  id: { type: "string", minLength: 1, maxLength: 64 },
  timestamp: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z$" },
  isoDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
  sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
  rationalAmount: {
    ...obj({ num: ref("int64"), denom: ref("int64") }, ["num", "denom"]),
    description: "Exact rational value num/denom with denom > 0 and no floating-point representation.",
    properties: {
      num: ref("int64"),
      denom: { allOf: [ref("int64")], description: "Positive denominator." },
    },
  },
};

function schemaFor(name: string, properties: Record<string, JsonSchema>, required: string[]): JsonSchema {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `urn:sure-accounting:schema:v1:${name}`,
    $comment: "SPDX-License-Identifier: MIT",
    title: `sure-accounting ${name} v1`,
    type: "object",
    additionalProperties: false,
    $defs: defs,
    required,
    properties,
  };
}

const common = {
  id: ref("id"),
  companyId: { type: "string", minLength: 1 },
  version: { type: "integer", minimum: 1 },
  createdAt: ref("timestamp"),
  updatedAt: ref("timestamp"),
};

export const CANONICAL_SCHEMAS: Record<string, JsonSchema> = {
  Company: schemaFor(
    "Company",
    {
      id: ref("id"),
      slug: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
      legalName: { type: "string", minLength: 1 },
      taxIdEncrypted: { type: ["string", "null"] },
      baseCurrencyCode: { type: "string", pattern: "^[A-Z]{3}$" },
      fiscalYearStartMonth: { type: "integer", minimum: 1, maximum: 12 },
      mfaPolicy: { enum: ["off", "optional", "required-admin", "required-all"] },
      sodThreshold: { oneOf: [ref("rationalAmount"), { type: "null" }] },
      wormEnabled: { type: "boolean" },
      wormMode: { enum: ["strict", "outbox"] },
      wormBucket: { type: ["string", "null"] },
      wormPrefix: { type: ["string", "null"] },
      wormLockMode: { enum: ["GOVERNANCE", "COMPLIANCE", null] },
      wormRetentionDays: { type: ["integer", "null"], minimum: 1 },
      wormBackupPolicy: { type: ["object", "null"] },
      status: { enum: ["active", "archived"] },
      version: common.version,
      createdAt: common.createdAt,
      updatedAt: common.updatedAt,
    },
    ["id", "slug", "legalName", "baseCurrencyCode", "fiscalYearStartMonth", "status", "version"],
  ),
  Book: schemaFor(
    "Book",
    {
      id: common.id,
      companyId: common.companyId,
      name: { type: "string", minLength: 1 },
      rootAccountId: { type: ["string", "null"] },
      rootTemplateId: { type: ["string", "null"] },
      wormSeqNo: ref("int64"),
      wormHeadHash: ref("sha256"),
      version: common.version,
      createdAt: common.createdAt,
      updatedAt: common.updatedAt,
    },
    ["id", "companyId", "name", "wormSeqNo", "wormHeadHash", "version"],
  ),
  Commodity: schemaFor(
    "Commodity",
    {
      id: common.id,
      companyId: common.companyId,
      namespace: { type: "string", minLength: 1 },
      mnemonic: { type: "string", minLength: 1 },
      fullname: { type: ["string", "null"] },
      cusip: { type: ["string", "null"] },
      fraction: ref("int64"),
      quoteFlag: { type: "boolean" },
      quoteSource: { type: ["string", "null"] },
      version: common.version,
    },
    ["id", "companyId", "namespace", "mnemonic", "fraction", "quoteFlag", "version"],
  ),
  Account: schemaFor(
    "Account",
    {
      id: common.id,
      companyId: common.companyId,
      bookId: { type: "string" },
      code: { type: ["string", "null"] },
      name: { type: "string", minLength: 1 },
      accountType: {
        enum: ["ROOT", "ASSET", "BANK", "CASH", "RECEIVABLE", "LIABILITY", "CREDIT", "PAYABLE", "EQUITY", "INCOME", "EXPENSE", "TRADING"],
      },
      commodityId: { type: "string" },
      commodityScu: ref("int64"),
      nonStdScu: { type: "boolean" },
      parentId: { type: ["string", "null"] },
      description: { type: ["string", "null"] },
      hidden: { type: "boolean" },
      placeholder: { type: "boolean" },
      normalBalance: { enum: ["DEBIT", "CREDIT"] },
      archived: { type: "boolean" },
      version: common.version,
      createdAt: common.createdAt,
      updatedAt: common.updatedAt,
    },
    ["id", "companyId", "bookId", "name", "accountType", "commodityId", "commodityScu", "normalBalance", "version"],
  ),
  Transaction: schemaFor(
    "Transaction",
    {
      id: common.id,
      companyId: common.companyId,
      bookId: { type: "string" },
      currencyId: { type: "string" },
      num: { type: ["string", "null"] },
      postDate: ref("isoDate"),
      enterDate: ref("timestamp"),
      description: { type: ["string", "null"] },
      status: {
        enum: ["draft", "pending_approval", "posting_pending_worm", "posted", "reversed", "voided"],
      },
      idempotencyKey: { type: ["string", "null"] },
      reversesTxId: { type: ["string", "null"] },
      createdBy: { type: ["string", "null"] },
      lastEditedBy: { type: ["string", "null"] },
      approvedBy: { type: ["string", "null"] },
      postedBy: { type: ["string", "null"] },
      postedAt: { type: ["string", "null"] },
      periodId: { type: ["string", "null"] },
      version: common.version,
      createdAt: common.createdAt,
      updatedAt: common.updatedAt,
    },
    ["id", "companyId", "bookId", "currencyId", "postDate", "enterDate", "status", "version"],
  ),
  Split: schemaFor(
    "Split",
    {
      id: common.id,
      companyId: common.companyId,
      txId: { type: "string" },
      accountId: { type: "string" },
      memo: { type: ["string", "null"] },
      action: { type: ["string", "null"] },
      reconcileState: { enum: ["n", "c", "y"] },
      reconcileDate: { oneOf: [ref("isoDate"), { type: "null" }] },
      value: ref("rationalAmount"),
      quantity: ref("rationalAmount"),
      lotId: { type: ["string", "null"] },
      lineOrder: { type: "integer", minimum: 0 },
    },
    ["id", "companyId", "txId", "accountId", "reconcileState", "value", "quantity", "lineOrder"],
  ),
  Lot: schemaFor(
    "Lot",
    {
      id: common.id,
      companyId: common.companyId,
      accountId: { type: "string" },
      isClosed: { type: "boolean" },
      title: { type: ["string", "null"] },
      notes: { type: ["string", "null"] },
      version: common.version,
    },
    ["id", "companyId", "accountId", "isClosed", "version"],
  ),
  AccountingPeriod: schemaFor(
    "AccountingPeriod",
    {
      id: common.id,
      companyId: common.companyId,
      bookId: { type: "string" },
      name: { type: "string", minLength: 1 },
      startDate: ref("isoDate"),
      endDate: ref("isoDate"),
      status: { enum: ["open", "soft_closed", "hard_closed"] },
      closedBy: { type: ["string", "null"] },
      closedAt: { oneOf: [ref("timestamp"), { type: "null" }] },
      closingTxId: { type: ["string", "null"] },
      version: common.version,
    },
    ["id", "companyId", "bookId", "name", "startDate", "endDate", "status", "version"],
  ),
  Price: schemaFor(
    "Price",
    {
      id: common.id,
      companyId: common.companyId,
      commodityId: { type: "string" },
      currencyId: { type: "string" },
      priceDate: ref("isoDate"),
      source: { type: ["string", "null"] },
      type: { enum: ["bid", "ask", "last", "nav", "transaction"] },
      value: ref("rationalAmount"),
      createdAt: common.createdAt,
    },
    ["id", "companyId", "commodityId", "currencyId", "priceDate", "type", "value"],
  ),
  MetadataSlot: schemaFor(
    "MetadataSlot",
    {
      id: common.id,
      companyId: common.companyId,
      objType: { type: "string", minLength: 1 },
      objId: { type: "string", minLength: 1 },
      slotKey: { type: "string", minLength: 1 },
      slotType: { enum: ["integer", "numeric", "string", "timestamp", "json", "guid"] },
      intVal: { oneOf: [ref("int64"), { type: "null" }] },
      num: {
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["num", "denom"],
            properties: { num: ref("int64"), denom: ref("int64") },
          },
          { type: "null" },
        ],
      },
      stringVal: { type: ["string", "null"] },
      jsonVal: { type: ["object", "array", "string", "number", "boolean", "null"] },
      guidVal: { type: ["string", "null"] },
    },
    ["id", "companyId", "objType", "objId", "slotKey", "slotType"],
  ),
  User: schemaFor(
    "User",
    {
      id: common.id,
      email: { type: "string", format: "email" },
      displayName: { type: "string" },
      passwordHash: { type: "string" },
      isSystemAdmin: { type: "boolean" },
      status: { enum: ["active", "locked", "disabled"] },
      version: common.version,
      createdAt: common.createdAt,
      updatedAt: common.updatedAt,
    },
    ["id", "email", "displayName", "passwordHash", "isSystemAdmin", "status", "version"],
  ),
  RoleAssignment: schemaFor(
    "RoleAssignment",
    {
      id: common.id,
      companyId: common.companyId,
      userId: { type: "string" },
      role: {
        enum: ["system_admin", "company_owner", "controller", "bookkeeper", "ap_ar_clerk", "auditor", "agent_scoped"],
      },
      policy: { type: ["object", "null"] },
      version: common.version,
      createdAt: common.createdAt,
    },
    ["id", "companyId", "userId", "role", "version"],
  ),
  LeaseLock: schemaFor(
    "LeaseLock",
    {
      companyId: common.companyId,
      resourceKey: { type: "string", minLength: 1 },
      ownerUserId: { type: ["string", "null"] },
      ownerSessionId: { type: ["string", "null"] },
      fenceToken: ref("int64"),
      acquiredAt: { type: "integer", minimum: 0 },
      expiresAt: { type: "integer", minimum: 0 },
    },
    ["companyId", "resourceKey", "fenceToken", "acquiredAt", "expiresAt"],
  ),
  WormReceipt: schemaFor(
    "WormReceipt",
    {
      id: common.id,
      companyId: common.companyId,
      bookId: { type: "string" },
      seqNo: ref("int64"),
      eventType: { type: "string", minLength: 1 },
      objId: { type: ["string", "null"] },
      payloadSha256: ref("sha256"),
      prevEntryHash: { oneOf: [ref("sha256"), { type: "null" }] },
      entryHash: ref("sha256"),
      signatures: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["alg", "keyId", "sig"],
          properties: {
            alg: { enum: ["ed25519", "ml-dsa-65"] },
            keyId: { type: "string" },
            sig: { type: "string" },
          },
        },
      },
      s3Bucket: { type: ["string", "null"] },
      s3Key: { type: ["string", "null"] },
      s3VersionId: { type: ["string", "null"] },
      retentionMode: { enum: ["GOVERNANCE", "COMPLIANCE", null] },
      retainUntil: { oneOf: [ref("timestamp"), { type: "null" }] },
      status: { enum: ["pending", "archived", "verified", "failed"] },
      archivedAt: { oneOf: [ref("timestamp"), { type: "null" }] },
      verifiedAt: { oneOf: [ref("timestamp"), { type: "null" }] },
    },
    ["id", "companyId", "bookId", "seqNo", "eventType", "payloadSha256", "entryHash", "status"],
  ),
  AuditEvent: schemaFor(
    "AuditEvent",
    {
      id: common.id,
      companyId: common.companyId,
      actorUserId: { type: ["string", "null"] },
      actorRole: { type: ["string", "null"] },
      eventType: { type: "string", minLength: 1 },
      objType: { type: ["string", "null"] },
      objId: { type: ["string", "null"] },
      summary: { type: ["object", "null"] },
      prevAuditHash: { oneOf: [ref("sha256"), { type: "null" }] },
      auditHash: ref("sha256"),
      createdAt: common.createdAt,
    },
    ["id", "companyId", "eventType", "auditHash", "createdAt"],
  ),
};

export const SCHEMA_NAMES = Object.keys(CANONICAL_SCHEMAS);

export function getSchema(name: string): JsonSchema {
  const schema = CANONICAL_SCHEMAS[name];
  if (!schema) throw new Error(`unknown schema "${name}" (known: ${SCHEMA_NAMES.join(", ")})`);
  return schema;
}

export function listSchemas(): Array<{ name: string; $id: string; title: string }> {
  return SCHEMA_NAMES.map((name) => ({
    name,
    $id: String(CANONICAL_SCHEMAS[name]!.$id),
    title: String(CANONICAL_SCHEMAS[name]!.title),
  }));
}
