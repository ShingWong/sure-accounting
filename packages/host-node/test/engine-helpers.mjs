// SPDX-License-Identifier: MIT
// Shared test helper for running the same GL scenario on SQLite, Turso and
// PostgreSQL. Mirrors the parity suite's schema-per-test isolation.

import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountingError, openDriver } from "../dist/index.js";

export const REQUIRE_ALL = process.env.SURE_ACCOUNTING_REQUIRE_ALL_ENGINES === "1";
const PG_URL = process.env.SURE_ACCOUNTING_TEST_PGURL ?? process.env.PGURL ?? process.env.DATABASE_URL;

function pgDriverConfig() {
  if (PG_URL) return { connectionString: PG_URL };
  if (process.env.PGHOST || process.env.PGUSER || process.env.PGDATABASE) {
    return {
      pg: {
        host: process.env.PGHOST ?? "localhost",
        port: Number(process.env.PGPORT ?? "5432"),
        database: process.env.PGDATABASE ?? "postgres",
        ...(process.env.PGUSER ? { user: process.env.PGUSER } : {}),
        ...(process.env.PGPASSWORD ? { password: process.env.PGPASSWORD } : {}),
      },
    };
  }
  return null;
}

export const ENGINES = ["sqlite", "turso", "postgres"];

export async function withEngine(engine, t, fn) {
  const tmp = engine === "postgres" ? null : mkdtempSync(join(tmpdir(), `sure-accounting-gl-${engine}-`));
  let driver;
  let admin;
  let schema;
  try {
    if (engine === "postgres") {
      const config = pgDriverConfig();
      if (!config) {
        if (REQUIRE_ALL) throw new Error("PostgreSQL required but no PGURL/DATABASE_URL or PG* env is set");
        t.skip("PostgreSQL connection environment not set");
        return undefined;
      }
      admin = await openDriver({ engine: "postgres", ...config });
      schema = `sure_gl_${process.pid}_${randomBytes(4).toString("hex")}`;
      await admin.execute(`CREATE SCHEMA "${schema}"`);
      if (config.pg) {
        driver = await openDriver({
          engine: "postgres",
          pg: { ...config.pg, options: `-c search_path=${schema}` },
        });
      } else {
        driver = await openDriver({
          engine: "postgres",
          connectionString: config.connectionString,
          pg: { options: `-c search_path=${schema}` },
        });
      }
    } else {
      const path = join(tmp, "accounting.db");
      driver = await openDriver({ engine, path });
    }
    return await fn(driver, { path: tmp ? join(tmp, "accounting.db") : undefined, schema });
  } catch (error) {
    if (error instanceof AccountingError && error.code === "E_STORE_UNSUPPORTED" && !REQUIRE_ALL) {
      t.skip(error.message);
      return undefined;
    }
    throw error;
  } finally {
    if (driver) await driver.close().catch(() => {});
    if (admin && schema) {
      await admin.execute(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    }
    if (admin) await admin.close().catch(() => {});
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}
