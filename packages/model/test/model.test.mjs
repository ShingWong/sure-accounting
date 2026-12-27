// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ALL_MODULES,
  CANONICAL_SCHEMAS,
  CORE_SCHEMA_INFO,
  CORE_TABLES,
  I64_MAX,
  I64_MIN,
  ONE,
  SCHEMA_NAMES,
  ZERO,
  absBigInt,
  absRational,
  addRational,
  buildSchemaInfo,
  ceilCents,
  compareRational,
  divRational,
  equalRational,
  fixedDecimalUnits,
  formatMoney,
  formatQuantity,
  gcd,
  getSchema,
  groupIntegerDigits,
  isIntegerRational,
  lcm,
  listSchemas,
  minRational,
  mulRational,
  negRational,
  normalizeRational,
  parseRational,
  parseRationalUnbounded,
  rational,
  rationalFromWire,
  rationalToWire,
  renderDdl,
  renderSchemaDdl,
  resolveModuleSelection,
  roundHalfEvenCents,
  roundHalfEvenInteger,
  roundHalfEvenUnits,
  subRational,
  toIntegerBigInt,
} from "../dist/index.js";
import { introspectSchemaFromDdl } from "@shing.wong/sure-factor/introspect";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");

const EXPECTED_SCHEMAS = [
  "Company",
  "Book",
  "Commodity",
  "Account",
  "Transaction",
  "Split",
  "Lot",
  "AccountingPeriod",
  "Price",
  "MetadataSlot",
  "User",
  "RoleAssignment",
  "LeaseLock",
  "WormReceipt",
  "AuditEvent",
];

test("canonical JSON Schemas: 15 v1 objects exported and mirrored on disk", () => {
  assert.deepEqual([...SCHEMA_NAMES].sort(), [...EXPECTED_SCHEMAS].sort());
  const index = JSON.parse(readFileSync(join(pkg, "schemas", "index.json"), "utf8"));
  assert.equal(index.schemas.length, EXPECTED_SCHEMAS.length);
  assert.match(index.$comment, /SPDX-License-Identifier: MIT/);
  for (const name of SCHEMA_NAMES) {
    const schema = getSchema(name);
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal(schema.$id, `urn:sure-accounting:schema:v1:${name}`);
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.ok(Array.isArray(schema.required));
    assert.ok(schema.$defs.rationalAmount);
    const onDisk = JSON.parse(readFileSync(join(pkg, "schemas", `${name}.schema.json`), "utf8"));
    assert.deepEqual(onDisk, CANONICAL_SCHEMAS[name]);
    assert.match(onDisk.$comment, /SPDX-License-Identifier: MIT/);
  }
  assert.equal(listSchemas().length, EXPECTED_SCHEMAS.length);
  assert.throws(() => getSchema("NoSuchThing"), /unknown schema/);
});

test("exact rational value objects: normalize, arithmetic, compare, wire", () => {
  assert.deepEqual(normalizeRational({ num: 2n, denom: 4n }), { num: 1n, denom: 2n });
  assert.deepEqual(normalizeRational({ num: -3n, denom: -6n }), { num: 1n, denom: 2n });
  assert.deepEqual(rational(0n, 17n), { num: 0n, denom: 1n });
  assert.deepEqual(addRational(rational(1n, 2n), rational(1n, 3n)), { num: 5n, denom: 6n });
  assert.deepEqual(subRational(rational(1n, 2n), rational(1n, 6n)), { num: 1n, denom: 3n });
  assert.deepEqual(mulRational(rational(2n, 3n), rational(9n, 4n)), { num: 3n, denom: 2n });
  assert.deepEqual(divRational(rational(2n, 3n), rational(4n, 9n)), { num: 3n, denom: 2n });
  assert.equal(compareRational(rational(1n, 3n), rational(1n, 2n)), -1);
  assert.equal(compareRational(rational(2n, 4n), rational(1n, 2n)), 0);
  assert.equal(compareRational(rational(3n, 2n), rational(1n, 2n)), 1);
  assert.deepEqual(rationalFromWire(rationalToWire(rational("9007199254740993", "100"))), {
    num: 9007199254740993n,
    denom: 100n,
  });
  assert.throws(() => normalizeRational({ num: 1n, denom: 0n }), /E_NUMERIC_OVERFLOW|zero denominator/);
  assert.throws(() => normalizeRational({ num: I64_MIN, denom: -1n }), /E_NUMERIC_OVERFLOW/);
  assert.throws(() => normalizeRational({ num: 1n, denom: I64_MIN }), /E_NUMERIC_OVERFLOW/);
  assert.throws(() => addRational(rational(I64_MAX, 1n), rational(1n, 1n)), /E_NUMERIC_OVERFLOW/);
  assert.throws(() => mulRational(rational(I64_MAX, 1n), rational(2n, 1n)), /E_NUMERIC_OVERFLOW/);
  assert.throws(() => divRational(rational(1n, 1n), rational(0n, 1n)), /E_NUMERIC_OVERFLOW|division by zero/);
});

test("DDL: simple profile is exactly the 7-table Core GL split across engines", () => {
  assert.deepEqual(
    CORE_TABLES.map((table) => table.name),
    [
      "books",
      "commodities",
      "accounts",
      "accounting_periods",
      "transactions",
      "splits",
      "metadata_slots",
    ],
  );
  const sqlite = renderSchemaDdl("sqlite", {});
  const turso = renderSchemaDdl("turso", {});
  const postgres = renderSchemaDdl("postgres", {});
  assert.deepEqual(sqlite.modules, ["core"]);
  assert.equal(sqlite.tables.length, 7);
  assert.equal(turso.tables.length, 7);
  assert.equal(postgres.tables.length, 7);
  assert.deepEqual(sqlite.tables, postgres.tables);
  assert.equal(sqlite.schemaVersion, 1);
  const sqliteText = sqlite.statements.join("\n");
  const postgresText = postgres.statements.join("\n");
  assert.match(sqliteText, /"placeholder" INTEGER NOT NULL DEFAULT 0/);
  assert.match(postgresText, /"placeholder" BOOLEAN NOT NULL DEFAULT FALSE/);
  assert.match(sqliteText, /"json_val" TEXT/);
  assert.match(postgresText, /"json_val" JSONB/);
  assert.match(sqliteText, /CREATE UNIQUE INDEX IF NOT EXISTS "accounts_book_id_code_uniq"/);
  assert.match(sqliteText, /WHERE code IS NOT NULL/);
  assert.match(postgresText, /CREATE TABLE IF NOT EXISTS "splits"/);
  assert.equal(renderDdl("sqlite", { profile: "all" }).length > sqlite.statements.length, true);
});

test("DDL: opt-in modules resolve additively and fail closed on unknown modules", () => {
  assert.deepEqual(resolveModuleSelection({}), ["core"]);
  assert.deepEqual(resolveModuleSelection({ profile: "simple" }), ["core"]);
  assert.deepEqual(resolveModuleSelection({ profile: "all" }), [...ALL_MODULES]);
  assert.deepEqual(resolveModuleSelection({ modules: ["auth"] }), ["core", "auth"]);
  assert.throws(() => resolveModuleSelection({ modules: ["unknown"] }), /unknown schema module/);
  const all = renderSchemaDdl("postgres", { profile: "all" });
  for (const table of [
    "companies",
    "users",
    "user_mfa",
    "company_memberships",
    "sure_state_sessions",
    "sure_state_leases",
    "audit_events",
    "worm_archives",
    "worm_backup_epochs",
    "worm_backup_manifests",
    "attachments",
    "prices",
    "lots",
    "scheduled_transactions",
    "recurrences",
    "ai_proposals",
  ]) {
    assert.ok(all.tables.includes(table), `expected table ${table}`);
  }
  const coreOnly = renderSchemaDdl("sqlite", {});
  for (const table of ["companies", "users", "worm_archives", "ai_proposals"]) {
    assert.equal(coreOnly.tables.includes(table), false);
  }
  // Aligned with sure-state@0.2.0 SQL stores: no shadow session/lock tables.
  assert.equal(all.tables.includes("sessions"), false);
  assert.equal(all.tables.includes("resource_locks"), false);
  const sessionColumns = all.statements
    .join("\n")
    .match(/CREATE TABLE IF NOT EXISTS "sure_state_sessions" \(([\s\S]*?)\n\)/)?.[1];
  assert.match(sessionColumns ?? "", /"session_json" TEXT NOT NULL/);
  assert.match(sessionColumns ?? "", /"identity_id" TEXT NOT NULL/);
  const leaseColumns = all.statements
    .join("\n")
    .match(/CREATE TABLE IF NOT EXISTS "sure_state_leases" \(([\s\S]*?)\n\)/)?.[1];
  assert.match(leaseColumns ?? "", /"lock_key" TEXT NOT NULL/);
  assert.match(leaseColumns ?? "", /"owner_id" TEXT NOT NULL/);
});

test("SchemaInfo is sure-factor shaped and matches the DDL tables", () => {
  assert.equal(CORE_SCHEMA_INFO.tables.length, 7);
  assert.ok(Array.isArray(CORE_SCHEMA_INFO.indexes));
  const accounts = CORE_SCHEMA_INFO.tables.find((table) => table.tableName === "accounts");
  assert.ok(accounts);
  const id = accounts.columns.find((column) => column.columnName === "id");
  assert.equal(id.isPrimaryKey, true);
  const bookId = accounts.columns.find((column) => column.columnName === "book_id");
  assert.deepEqual(bookId.foreignKey, { table: "books", column: "id" });
  const accountType = accounts.columns.find((column) => column.columnName === "account_type");
  assert.ok(accountType.enumValues.includes("ASSET"));
  const all = buildSchemaInfo({ profile: "all" });
  assert.ok(all.tables.length > CORE_SCHEMA_INFO.tables.length);
  const introspected = introspectSchemaFromDdl(renderDdl("sqlite", {}).join(";\n"));
  assert.deepEqual(
    introspected.tables.map((table) => table.tableName).sort(),
    CORE_SCHEMA_INFO.tables.map((table) => table.tableName).sort(),
  );
});

test("exact rational canonical parsing, math, rounding and fixed-decimal formatting", () => {
  // Exact parsing covers decimals, fractions, integers and wire/object forms.
  assert.deepEqual(parseRational("12.34"), { num: 617n, denom: 50n });
  assert.deepEqual(parseRational("-0.5"), { num: -1n, denom: 2n });
  assert.deepEqual(parseRational(".25"), { num: 1n, denom: 4n });
  assert.deepEqual(parseRational("3/2"), { num: 3n, denom: 2n });
  assert.deepEqual(parseRational("7"), { num: 7n, denom: 1n });
  assert.deepEqual(parseRational({ num: 6n, denom: 8n }), { num: 3n, denom: 4n });
  assert.deepEqual(parseRational({ num: "6", denom: "8" }), { num: 3n, denom: 4n });
  assert.deepEqual(parseRationalUnbounded("90071992547409931234567890/3"), {
    num: 30023997515803310411522630n,
    denom: 1n,
  });

  // Canonical integer primitives and predicates.
  assert.equal(gcd(48n, 18n), 6n);
  assert.equal(gcd(-48n, 18n), 6n);
  assert.equal(lcm(21n, 6n), 42n);
  assert.equal(absBigInt(-9n), 9n);
  assert.deepEqual(negRational(rational(3n, 2n)), rational(-3n, 2n));
  assert.deepEqual(absRational(rational(-3n, 2n)), rational(3n, 2n));
  assert.equal(equalRational(rational(2n, 4n), rational(1n, 2n)), true);
  assert.deepEqual(minRational(rational(1n, 2n), rational(1n, 3n)), rational(1n, 3n));
  assert.equal(isIntegerRational(rational(4n, 2n)), true);
  assert.equal(isIntegerRational(rational(1n, 2n)), false);
  assert.equal(toIntegerBigInt(rational(4n, 2n)), 2n);
  assert.deepEqual(ZERO, { num: 0n, denom: 1n });
  assert.deepEqual(ONE, { num: 1n, denom: 1n });

  // Half-even ties: 0.005 -> 0.00, 0.015 -> 0.02, 0.025 -> 0.02.
  assert.deepEqual(roundHalfEvenCents(rational(1n, 200n)), rational(0n, 1n));
  assert.deepEqual(roundHalfEvenCents(rational(3n, 200n)), rational(1n, 50n));
  assert.deepEqual(roundHalfEvenCents(rational(5n, 200n)), rational(1n, 50n));
  assert.equal(roundHalfEvenInteger(15n, 10n), 2n);
  assert.equal(roundHalfEvenInteger(-15n, 10n), -2n);
  assert.equal(roundHalfEvenInteger(25n, 10n), 2n);
  assert.deepEqual(roundHalfEvenUnits(rational(1n, 8n), 2), rational(3n, 25n));

  // Ceil toward +infinity for positive and negative values.
  assert.deepEqual(ceilCents(rational(1001n, 1000n)), rational(101n, 100n));
  assert.deepEqual(ceilCents(rational(-1001n, 1000n)), rational(-1n, 1n));
  assert.deepEqual(ceilCents(rational(100n, 100n)), rational(1n, 1n));

  assert.deepEqual(fixedDecimalUnits(rational(3n, 2n), 2), { negative: false, magnitude: 150n });
  assert.equal(groupIntegerDigits("1234567"), "1,234,567");
  assert.equal(groupIntegerDigits("-1234"), "-1,234");

  // Money and quantity formatting (including the inventory live-bug cases).
  assert.equal(formatMoney(rational(1n, 200n)), "0.00");
  assert.equal(formatMoney(rational(3n, 200n)), "0.02");
  assert.equal(formatMoney(rational(5n, 200n)), "0.02");
  assert.equal(formatMoney(rational(100n, 1n)), "100.00");
  assert.equal(formatMoney(rational(3n, 2n)), "1.50");
  assert.equal(formatMoney(rational(-3n, 2n)), "-1.50");
  assert.equal(formatMoney(rational(123456789n, 100n)), "1,234,567.89");
  assert.equal(formatQuantity(rational(5n, 1n)), "5");
  assert.equal(formatQuantity(rational(5n, 2n)), "2.5");
  assert.equal(formatQuantity(rational(1n, 2000n)), "0.0005");
  assert.equal(formatQuantity(rational(-5n, 1n)), "-5");
});
