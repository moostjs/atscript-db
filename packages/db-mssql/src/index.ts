import { DbSpace } from "@atscript/db";

import { MssqlDriver } from "./driver/mssql-driver";
import { MssqlAdapter } from "./mssql-adapter";
import type { TMssqlDriverOptions } from "./types";

export { MssqlAdapter } from "./mssql-adapter";
export { MssqlDriver } from "./driver/mssql-driver";
// NOTE: the build-time plugin (MssqlPlugin) is deliberately NOT re-exported here.
// It lives on the dedicated './plugin' subpath only: the plugin imports
// @atscript/core (the compiler, which carries rolldown + its native binding),
// so re-exporting it from this RUNTIME entry drags the whole compiler into
// every consumer's server bundle — and crashes prod containers that lack the
// platform-specific @rolldown/binding-* package at runtime.
export { buildWhere } from "./filter-builder";
export type { TSqlFragment } from "./filter-builder";
export type {
  TMssqlAdapterOptions,
  TMssqlConfig,
  TMssqlDriver,
  TMssqlDriverOptions,
  TMssqlExecutor,
  TMssqlPoolLike,
  TMssqlRunResult,
  TMssqlServerInfo,
  TMssqlTransaction,
} from "./types";

/** The keys {@link createAdapter} takes in its `options`. */
const OPTION_KEYS = new Set(["pool", "logger"]);

/**
 * Creates a {@link DbSpace} backed by a SQL Server connection pool. Nothing
 * connects until the first statement.
 *
 * @param uri - a connection URL (`mssql://user:password@host:1433/db?encrypt=true`,
 *   `sqlserver://` alike) or an ADO connection string (`Server=…;Database=…`)
 * @param options - `pool` (`{ max, min, idleTimeoutMillis }`) and `logger`
 *   of the driver ({@link TMssqlDriverOptions}); any other key throws
 * @returns A `DbSpace` that creates `MssqlAdapter` instances per table.
 */
export function createAdapter(uri: string, options?: Record<string, unknown>): DbSpace {
  const unknown = Object.keys(options ?? {}).filter((key) => !OPTION_KEYS.has(key));
  if (unknown.length > 0) {
    throw new Error(`Unknown SQL Server adapter option(s): ${unknown.join(", ")}`);
  }
  const driver = new MssqlDriver(uri, (options ?? {}) as TMssqlDriverOptions);
  return new DbSpace(() => new MssqlAdapter(driver), { onClose: () => driver.close() });
}
