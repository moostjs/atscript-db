import { liveServer } from "../../../db/test-kit/live-server";

/**
 * The live MySQL or MariaDB the `*.live.spec.ts` suites run against: an admin connection
 * from `ATSCRIPT_MYSQL_TEST_URL` (or `MYSQL_TEST_URI`), else a local server.
 * Each suite creates and drops its own database(s). Helpers never throw a
 * driver error as is, and never print the URL — see `liveServer`.
 */
export const mysqlServer = liveServer(
  ["ATSCRIPT_MYSQL_TEST_URL", "MYSQL_TEST_URI"],
  "mysql://root:test@127.0.0.1:33071",
);

/** `database`'s connection URL on the live server. */
export const mysqlDbUrl = (database: string): string => mysqlServer.dbUrl(database);

/** One statement over a fresh admin connection (no database). @throws a redacted `Error` */
async function run(sql: string, connectTimeoutMs = 15_000): Promise<unknown> {
  try {
    const mysql = await import("mysql2/promise");
    // a short connect timeout only for the reachability probe — a slow (remote)
    // server must not make a setup statement fail
    const conn = await mysql.createConnection({
      uri: mysqlServer.dbUrl(""),
      connectTimeout: connectTimeoutMs,
    });
    try {
      return (await conn.query(sql))[0];
    } finally {
      await conn.end();
    }
  } catch (error) {
    throw mysqlServer.error("MySQL admin statement failed", error);
  }
}

/** {@link run}, answering whether it succeeded. */
export function mysqlAdmin(sql: string): Promise<boolean> {
  return run(sql).then(
    () => true,
    () => false,
  );
}

/** Whether the live server answers; suites `describe.skipIf(!reachable)`. */
export function mysqlReachable(): Promise<boolean> {
  return run("SELECT 1", 5000).then(
    () => true,
    () => false,
  );
}

/** Whether the live server is a MariaDB, where a spec's expectation differs. */
export async function mysqlIsMariaDb(): Promise<boolean> {
  const rows = (await run("SELECT VERSION() AS v")) as Array<{ v: string }>;
  return /mariadb/i.test(rows[0]!.v);
}

/**
 * Whether the server ends a REPEATABLE READ transaction that locks or changes a row which another
 * one changed after its snapshot (MariaDB's `innodb_snapshot_isolation`, on by default in newer
 * versions). MySQL waits for the other one and goes on.
 */
export async function mysqlRefusesChangedRows(): Promise<boolean> {
  const rows = (await run("SHOW VARIABLES LIKE 'innodb_snapshot_isolation'")) as Array<{
    Value: string;
  }>;
  return rows[0]?.Value === "ON";
}

/**
 * A `COLUMN_TYPE` in MySQL's words: MariaDB reports a display width (`int(11)`) and the
 * `LONGTEXT` that its `JSON` is.
 */
export function mysqlColumnType(type: string, mariaDb: boolean): string {
  if (!mariaDb || type === "tinyint(1)") return type;
  return type === "longtext" ? "json" : type.replace(/int\(\d+\)/, "int");
}

/** `DROP DATABASE IF EXISTS`; best effort. */
export async function dropMysqlDatabase(database: string): Promise<void> {
  await mysqlAdmin(`DROP DATABASE IF EXISTS \`${database}\``);
}

/**
 * A fresh, empty `database` (dropped first); its connection URL.
 * @throws a redacted `Error` when it cannot be created
 */
export async function recreateMysqlDatabase(database: string): Promise<string> {
  await dropMysqlDatabase(database);
  await run(`CREATE DATABASE \`${database}\``);
  return mysqlDbUrl(database);
}

/**
 * The column definitions mysql2 reads for `sql` on `database` (a fresh
 * connection, no typeCast).
 * @throws a redacted `Error`
 */
export async function mysqlFields(
  database: string,
  sql: string,
): Promise<import("mysql2").FieldPacket[]> {
  try {
    const mysql = await import("mysql2/promise");
    const conn = await mysql.createConnection({ uri: mysqlServer.dbUrl(database) });
    try {
      const [, fields] = await conn.query(sql);
      return fields;
    } finally {
      await conn.end();
    }
  } catch (error) {
    throw mysqlServer.error("MySQL metadata query failed", error);
  }
}
