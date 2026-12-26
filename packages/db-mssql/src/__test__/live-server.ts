import { DbSpace } from "@atscript/db";

import { liveServer } from "../../../db/test-kit/live-server";
import { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import type { TMssqlDriver, TMssqlDriverOptions } from "../types";

const lane = process.env.ATSCRIPT_MSSQL_LANE;

/**
 * The azure lane (`ATSCRIPT_MSSQL_LANE=azure`): Azure SQL Database. A test of
 * what only a SQL Server instance has (server-level objects, msdb,
 * `sp_configure`, logins, `USE`, cross-database names) skips there with
 * `it.skipIf(onAzure)` and says why.
 */
export const onAzure = lane === "azure";

if (onAzure && !process.env.ATSCRIPT_MSSQL_AZURE_TEST_URL) {
  throw new Error("ATSCRIPT_MSSQL_LANE=azure needs ATSCRIPT_MSSQL_AZURE_TEST_URL");
}

/**
 * The live SQL Server the `*.live.spec.ts` suites run against: an admin
 * connection from `ATSCRIPT_MSSQL_TEST_URL` (or `MSSQL_URI`), or — with
 * `ATSCRIPT_MSSQL_LANE=2022` — from `ATSCRIPT_MSSQL2022_TEST_URL`, or — with
 * `ATSCRIPT_MSSQL_LANE=azure` — from `ATSCRIPT_MSSQL_AZURE_TEST_URL`, else a
 * local server. Each suite creates and drops its own database(s); on Azure
 * SQL each goes into the elastic pool `ATSCRIPT_MSSQL_AZURE_POOL`. Helpers
 * never throw a driver error as is, and never print the URL — see
 * `liveServer`.
 */
const mssqlServer = liveServer(
  onAzure
    ? ["ATSCRIPT_MSSQL_AZURE_TEST_URL"]
    : lane === "2022"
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

/** `SERVERPROPERTY('EngineEdition')` of Azure SQL Database. */
const AZURE_SQL_DATABASE = 5;

/** Whether `driver`'s server is Azure SQL Database (the first call connects). */
const isAzureSql = async (driver: MssqlDriver) =>
  (await driver.serverInfo()).engineEdition === AZURE_SQL_DATABASE;

/** Drops `database` when it exists (closing its connections); best effort. */
export async function dropMssqlDatabase(database: string): Promise<void> {
  const db = databaseName(database);
  await withAdmin(async (driver) => {
    if (!(await isAzureSql(driver))) {
      await driver.exec(
        `IF DB_ID(N'${db}') IS NOT NULL BEGIN ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${db}] END`,
      );
    } else if (await driver.get(`SELECT 1 AS "one" FROM sys.databases WHERE name = N'${db}'`)) {
      // Azure SQL: DB_ID() of another database is NULL, and there is no
      // SINGLE_USER — its DROP DATABASE ends the database's sessions itself
      await driver.exec(`DROP DATABASE [${db}]`);
    }
  }).catch(() => undefined);
}

/**
 * The `CREATE DATABASE` of `db`: on Azure SQL, in the elastic pool
 * `ATSCRIPT_MSSQL_AZURE_POOL`.
 * @throws on Azure SQL without a pool name — a database outside a pool is a
 *   standalone one, billed on its own
 */
function createDatabaseSql(db: string, azure: boolean): string {
  if (!azure) return `CREATE DATABASE [${db}]`;
  const pool = process.env.ATSCRIPT_MSSQL_AZURE_POOL;
  if (!pool) {
    throw new Error(
      "Refusing to create a database on Azure SQL without ATSCRIPT_MSSQL_AZURE_POOL: outside an elastic pool it is a standalone database, billed on its own",
    );
  }
  if (!/^[\w-]+$/.test(pool)) throw new Error("ATSCRIPT_MSSQL_AZURE_POOL is not a pool name");
  return `CREATE DATABASE [${db}] ( SERVICE_OBJECTIVE = ELASTIC_POOL( name = [${pool}] ) )`;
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
  const azure = await withAdmin(async (driver) => {
    const isAzure = await isAzureSql(driver);
    await driver.exec(createDatabaseSql(db, isAzure));
    // Azure SQL creates it with READ_COMMITTED_SNAPSHOT ON already; there an
    // ALTER right after the CREATE fails now and then (5069), or makes the
    // first login fail — so it runs only to turn it OFF, and again on a failure
    if (isAzure && rcsi) return isAzure;
    const alter = () =>
      driver.exec(
        `ALTER DATABASE [${db}] SET READ_COMMITTED_SNAPSHOT ${rcsi ? "ON" : "OFF"} WITH ROLLBACK IMMEDIATE`,
      );
    await (isAzure ? settling(alter) : alter());
    return isAzure;
  });
  const url = mssqlServer.dbUrl(db);
  // Azure SQL refuses logins to a new database for a moment
  if (azure) await settling(() => withDriver(url, (driver) => driver.get("SELECT 1 AS one")));
  return url;
}

/** `fn` again, up to 10 times 3 s apart, while it fails: for what Azure SQL refuses right after a CREATE DATABASE. */
async function settling<R>(fn: () => Promise<R>): Promise<R> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

/** `fn` over a fresh driver on `url`, closed after. */
async function withDriver<R>(url: string, fn: (driver: MssqlDriver) => Promise<R>): Promise<R> {
  const driver = new MssqlDriver(url, { logger: quiet });
  try {
    return await fn(driver);
  } finally {
    await driver.close().catch(() => undefined);
  }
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
