import type { TSqlFragment } from "@atscript/db-sql-tools";

import { qi } from "./dialect";

/**
 * The name an UPDATE / DELETE of a bounded write targets: build it over
 * this table name (`buildUpdate(mssqlDialect, BOUNDED_TARGET, …)`) and wrap
 * it with {@link boundedWrite}.
 */
export const BOUNDED_TARGET = "_w";

/** The rows a bounded write may touch. */
export interface TMssqlWriteBound {
  /** At most this many (a positive integer, rendered inline). */
  count: number;
  /** The first ones in this rendered `ORDER BY` list; any ones without it. */
  orderBy?: string;
}

/**
 * `WITH "_w" AS (SELECT TOP (n) * FROM t WHERE … [ORDER BY …]) <write>`: the
 * UPDATE / DELETE `write` (over {@link BOUNDED_TARGET}) touches the first
 * `bound.count` rows matching `where`. Reading and writing them is one step:
 * a concurrent writer of the same rows waits, then takes the next matches.
 * The CTE's params come before the write's.
 */
export function boundedWrite(
  quotedTable: string,
  where: TSqlFragment,
  bound: TMssqlWriteBound,
  write: TSqlFragment,
): TSqlFragment {
  const order = bound.orderBy ? ` ORDER BY ${bound.orderBy}` : "";
  return {
    sql: `WITH ${qi(BOUNDED_TARGET)} AS (SELECT TOP (${bound.count}) * FROM ${quotedTable} WHERE ${where.sql}${order}) ${write.sql}`,
    params: [...where.params, ...write.params],
  };
}
