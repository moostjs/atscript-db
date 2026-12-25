import { DbSpace } from "@atscript/db";

import { liveServer } from "../../../db/test-kit/live-server";
import { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import type { TMssqlDriver, TMssqlDriverOptions } from "../types";

/**
 * The live SQL Server the `*.live.spec.ts` suites run against: an admin
 * connection from `ATSCRIPT_MSSQL_TEST_URL` (or `MSSQL_URI`), or — with
 * `ATSCRIPT_MSSQL_LANE=2022` — from `ATSCRIPT_MSSQL2022_TEST_URL`, else a
 * local server. Each suite creates and drops its own database(s). Helpers
 * never throw a driver error as is, and never print the URL — see
 * `liveServer`.
 */
const mssqlServer = liveServer(
  process.env.ATSCRIPT_MSSQL_LANE === "2022"
    ? ["ATSCRIPT_MSSQL2022_TEST_URL"]
    : ["ATSCRIPT_MSSQL_TEST_URL", "MSSQL_URI"],
  "mssql://sa:Atscript_test1@127.0.0.1:14331?encrypt=true&trustServerCertificate=true",
);

/** A driver logger that drops the driver's warnings. */
export const quiet = { warn: () => undefined };

/** The isolation level of the session a statement runs on (column `iso`). */
export const LEVEL_SQL = `SELECT transaction_isolation_level AS "iso" FROM sys.dm_exec_sessions WHERE session_id = @@SPID`;

/** `fn` over a fresh admin driver on `master`. @throws a redacted `Error` */
async function withAdmin<R>(
  fn: (driver: MssqlDriver) => Promise<R>,
  connectTimeoutMs = 15_000,
): Promise<R> {
  try {
    const url = new URL(mssqlServer.dbUrl("master"));
    // a short connect timeout only for the reachability probe — a slow (remote)
    // server must not make a setup statement fail
    url.searchParams.set("connectTimeout", String(connectTimeoutMs));
    const driver = new MssqlDriver(url.toString(), { logger: quiet });
    try {
      return await fn(driver);
    } finally {
      await driver.close().catch(() => undefined);
    }
  } catch (error) {
    throw mssqlServer.error("SQL Server admin statement failed", error);
  }
}

/** Runs admin statements, answering whether they succeeded. */
function mssqlAdmin(...statements: string[]): Promise<boolean> {
  return withAdmin(async (driver) => {
    for (const sql of statements) await driver.exec(sql);
  }).then(
    () => true,
    () => false,
  );
}

/** Whether the live server answers; suites `describe.skipIf(!reachable)`. */
export function mssqlReachable(): Promise<boolean> {
  return withAdmin((driver) => driver.get("SELECT 1 AS one"), 5000).then(
    () => true,
    () => false,
  );
}

function databaseName(database: string): string {
  if (!/^\w+$/.test(database)) throw new Error(`Bad test database name "${database}"`);
  return database;
}

/** Drops `database` when it exists (closing its connections); best effort. */
export async function dropMssqlDatabase(database: string): Promise<void> {
  const db = databaseName(database);
  await mssqlAdmin(
    `IF DB_ID(N'${db}') IS NOT NULL BEGIN ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}] END`,
  );
}

/**
 * A fresh, empty `database` (dropped first) with READ_COMMITTED_SNAPSHOT ON
 * (`rcsi: false`: OFF, SQL Server's locking READ COMMITTED); its connection
 * URL.
 * @throws a redacted `Error` when it cannot be created
 */
export async function recreateMssqlDatabase(database: string, rcsi = true): Promise<string> {
  const db = databaseName(database);
  await dropMssqlDatabase(db);
  await withAdmin(async (driver) => {
    await driver.exec(`CREATE DATABASE [${db}]`);
    await driver.exec(
      `ALTER DATABASE [${db}] SET READ_COMMITTED_SNAPSHOT ${rcsi ? "ON" : "OFF"} WITH ROLLBACK IMMEDIATE`,
    );
  });
  return mssqlServer.dbUrl(db);
}

/**
 * A fresh `database` ({@link recreateMssqlDatabase}, `rcsi` as there) and a
 * `DbSpace` of `MssqlAdapter`s over a {@link quiet} driver on it (`pool`:
 * its pool options); closing the space closes the driver. `url` connects to
 * the database (never print it).
 */
export async function openMssqlSpace(
  database: string,
  pool?: TMssqlDriverOptions["pool"],
  rcsi = true,
): Promise<{ driver: MssqlDriver; space: DbSpace; url: string }> {
  const url = await recreateMssqlDatabase(database, rcsi);
  const driver = new MssqlDriver(url, { logger: quiet, pool });
  const space = new DbSpace(() => new MssqlAdapter(driver), { onClose: () => driver.close() });
  return { driver, space, url };
}

/** `driver` as it would answer on SQL Server 2022: no `vector` type. */
export function as2022(driver: MssqlDriver): TMssqlDriver {
  return {
    run: (sql, params) => driver.run(sql, params),
    all: (sql, params) => driver.all(sql, params),
    get: (sql, params) => driver.get(sql, params),
    exec: (sql) => driver.exec(sql),
    begin: (isolation) => driver.begin(isolation),
    serverInfo: async () => ({ ...(await driver.serverInfo()), vectorType: false }),
    knownServerInfo: () => {
      const info = driver.knownServerInfo();
      return info && { ...info, vectorType: false };
    },
    close: async () => undefined,
  } as TMssqlDriver;
}
