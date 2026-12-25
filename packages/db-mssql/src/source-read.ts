import type { DbControls } from "@atscript/db";
import { buildSelect } from "@atscript/db-sql-tools";
import type { TSqlFragment } from "@atscript/db-sql-tools";

import { mssqlDialect } from "./dialect";

/**
 * A page read from `source`, a FROM clause with its own parameters (a table,
 * a join, a derived table): `buildSelect` over it (the `$select` projection,
 * else `*`; `extra` verbatim; `where`; ORDER BY `$sort`, else `order`;
 * paging), the source's parameters first — they come first in the text, and
 * the T-SQL dialect leaves `?` unnumbered.
 */
export function sourceRead(
  source: TSqlFragment,
  where: TSqlFragment,
  controls: DbControls,
  order: TSqlFragment | undefined,
  extra: string | undefined,
): TSqlFragment {
  const select = buildSelect(
    mssqlDialect,
    { sql: source.sql, hint: "" },
    where,
    controls,
    undefined,
    order,
    extra,
  );
  return { sql: select.sql, params: [...source.params, ...select.params] };
}
