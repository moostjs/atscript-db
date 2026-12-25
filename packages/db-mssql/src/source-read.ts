import type { DbControls } from "@atscript/db";
import { GEO_DISTANCE_ALIAS, SEARCH_SOURCE_ALIAS, buildSelect } from "@atscript/db-sql-tools";
import type { TGeoWindow, TSqlFragment } from "@atscript/db-sql-tools";

import { mssqlDialect } from "./dialect";
import { qi, quoteTableName } from "./quote";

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
  order: TSqlFragment,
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

// ── distance-ranked sources (geo and vector search) ─────────────────────────

/** The distance column of {@link distanceSource}: renamed to `$distance` / turned into `$score` after the read. */
const DISTANCE = qi(GEO_DISTANCE_ALIAS);

/** `"t"."col"`: a column of the searched table inside {@link distanceSource}. */
export function sourceColumn(column: string): string {
  return `${qi(SEARCH_SOURCE_ALIAS)}.${qi(column)}`;
}

/**
 * `(SELECT "t".*, <distance> AS "__atscript_distance" FROM <table> AS "t"
 * WHERE <where>) AS "t"`: the rows of `table` matching `where` (rendered with
 * the qualifier `"t"`), each with its `distance` (its columns qualified by
 * {@link sourceColumn}). A geo or vector page reads it with
 * {@link distanceRead}, so its `$select`, decimal reads and order apply over
 * the row's own columns.
 */
export function distanceSource(
  table: string,
  distance: TSqlFragment,
  where: TSqlFragment,
): TSqlFragment {
  const t = qi(SEARCH_SOURCE_ALIAS);
  return {
    sql: `(SELECT ${t}.*, ${distance.sql} AS ${DISTANCE} FROM ${quoteTableName(table)} AS ${t} WHERE ${where.sql}) AS ${t}`,
    params: [...distance.params, ...where.params],
  };
}

/**
 * The WHERE over a {@link distanceSource}: the rows with a distance (a row
 * without a point or a vector has none), within the window.
 */
export function distanceWindow(window: TGeoWindow): TSqlFragment {
  let sql = `${DISTANCE} IS NOT NULL`;
  const params: unknown[] = [];
  if (window.maxDistance !== undefined) {
    sql += ` AND ${DISTANCE} <= ?`;
    params.push(window.maxDistance);
  }
  if (window.minDistance !== undefined) {
    sql += ` AND ${DISTANCE} >= ?`;
    params.push(window.minDistance);
  }
  return { sql, params };
}

/**
 * A page of a {@link distanceSource} ({@link sourceRead}): within `window`,
 * closest first, rows at one distance by the primary key (stable pages;
 * `$sort` is not used); the distance column kept under a `$select` (`*` has
 * it), before the `extra` columns.
 */
export function distanceRead(
  source: TSqlFragment,
  window: TGeoWindow,
  controls: DbControls,
  pkCols: readonly string[],
  extra: string | undefined,
): TSqlFragment {
  const order = [DISTANCE, ...pkCols.map((c) => qi(c))].map((k) => `${k} ASC`).join(", ");
  const kept = controls.$select?.asArray?.length ? DISTANCE : undefined;
  return sourceRead(
    source,
    distanceWindow(window),
    { ...controls, $sort: undefined },
    { sql: order, params: [] },
    kept && extra ? `${kept}, ${extra}` : (kept ?? extra),
  );
}
