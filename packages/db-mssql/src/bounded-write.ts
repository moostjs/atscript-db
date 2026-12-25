import type { TDbWriteLimit } from "@atscript/db";
import { EMPTY_AND, orderByList, writeLimitCount } from "@atscript/db-sql-tools";
import type { TSqlFragment, TSqlWriteLimit } from "@atscript/db-sql-tools";

import { mssqlDialect, qi, quoteTableName } from "./dialect";

/** The name the UPDATE / DELETE of a bounded write targets: its CTE. */
const BOUNDED_TARGET = "_w";

/** The CTE bound of a `limit` (its count and its rendered `ORDER BY` list). */
export function writeBound(limit: TDbWriteLimit): TSqlWriteLimit {
  return {
    count: writeLimitCount(limit),
    orderBy: orderByList(mssqlDialect, limit.sort, limit.nulls),
  };
}

/**
 * The UPDATE / DELETE `build` renders over `table` and `where` — or, with a
 * `bound`, `WITH "_w" AS (SELECT TOP (n) * FROM t WHERE … [ORDER BY …]) <write>`,
 * where `build` renders the write over `"_w"` and `1=1`: it touches the first
 * `bound.count` rows matching `where`. Reading and writing them is one step:
 * a concurrent writer of the same rows waits, then takes the next matches.
 * The CTE's params come before the write's.
 */
export function boundedWrite(
  table: string,
  where: TSqlFragment,
  bound: TSqlWriteLimit | undefined,
  build: (table: string, where: TSqlFragment) => TSqlFragment,
): TSqlFragment {
  if (!bound) return build(table, where);
  const write = build(BOUNDED_TARGET, EMPTY_AND);
  const order = bound.orderBy ? ` ORDER BY ${bound.orderBy}` : "";
  return {
    sql: `WITH ${qi(BOUNDED_TARGET)} AS (SELECT TOP (${bound.count}) * FROM ${quoteTableName(table)} WHERE ${where.sql}${order}) ${write.sql}`,
    params: [...where.params, ...write.params],
  };
}
