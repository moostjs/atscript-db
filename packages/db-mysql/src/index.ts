import { DbSpace } from "@atscript/db";

import { MysqlAdapter } from "./mysql-adapter";
import { Mysql2Driver } from "./mysql2-driver";

export { MysqlAdapter } from "./mysql-adapter";
export { Mysql2Driver } from "./mysql2-driver";
export type { TMysql2DriverOptions } from "./mysql2-driver";
// NOTE: the build-time plugin (MysqlPlugin) is deliberately NOT re-exported here.
// It lives on the dedicated './plugin' subpath only: the plugin imports
// @atscript/core (the compiler, which carries rolldown + its native binding),
// so re-exporting it from this RUNTIME entry drags the whole compiler into
// every consumer's server bundle — and crashes prod containers that lack the
// platform-specific @rolldown/binding-* package at runtime.
export { buildWhere } from "./filter-builder";
export type { TSqlFragment } from "./filter-builder";
export type {
  TMysqlDriver,
  TMysqlRunResult,
  TMysqlConnection,
  TMysqlAdapterOptions,
} from "./types";

/**
 * Creates a {@link DbSpace} backed by a MySQL connection pool.
 *
 * @param uri - MySQL connection URI (e.g., `mysql://root@localhost:3306/mydb`)
 * @param options - Additional pool options passed to mysql2. `strictMode: false`
 *   (not a pool option) opts out of the per-session `STRICT_TRANS_TABLES` and `utcSession: true`
 *   sets every session's time zone to UTC ({@link Mysql2Driver});
 *   `viewJoinPruning: false` (not a pool option) reads managed views by name
 *   ({@link TMysqlAdapterOptions}).
 * @returns A `DbSpace` that creates `MysqlAdapter` instances per table.
 */
export function createAdapter(uri: string, options?: Record<string, unknown>): DbSpace {
  const { strictMode, utcSession, viewJoinPruning, ...pool } = options ?? {};
  const driver = new Mysql2Driver({ uri, ...pool } as any, {
    strictMode: strictMode as boolean | undefined,
    utcSession: utcSession as boolean | undefined,
  });
  const adapterOptions = { viewJoinPruning: viewJoinPruning as boolean | undefined };
  return new DbSpace(() => new MysqlAdapter(driver, adapterOptions), {
    onClose: () => driver.close(),
  });
}
