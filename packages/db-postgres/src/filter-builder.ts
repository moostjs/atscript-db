import type { FilterExpr } from "@atscript/db";
import type { TFilterVisitorOptions, TSqlFragment } from "@atscript/db-sql-tools";
import { buildWhere as _buildWhere } from "@atscript/db-sql-tools";

import { pgDialect } from "./sql-builder";

export type { TSqlFragment };

/**
 * Translates a filter expression into a parameterized PostgreSQL WHERE clause.
 *
 * Note: The returned fragment uses `?` placeholders (not `$N`).
 * Finalization to `$N` happens when the fragment is consumed by a DML builder
 * (buildSelect, buildUpdate, etc.) via the dialect's `paramPlaceholder`.
 *
 * Case-insensitive columns (`@db.collate 'nocase'`) are handled by CITEXT
 * column type at the storage level — no query-side wrapping needed.
 *
 * Relational predicates (`$some` / `$none`) render as correlated `EXISTS`
 * subqueries referencing the outer table by `opts.qualifier` (default: the
 * source table) — a statement with an aliased FROM must pass its alias.
 */
export function buildWhere(filter: FilterExpr, opts?: TFilterVisitorOptions): TSqlFragment {
  return _buildWhere(pgDialect, filter, opts);
}

/**
 * The `placeholder` of a table's filters (`TFilterVisitorOptions`): an
 * integer operand (a whole JS number or a bigint) on one of `narrowIntColumns`
 * — its INTEGER / SMALLINT columns — binds as `CAST(? AS BIGINT)`, any other
 * operand as `?`. An untyped parameter takes the column's type, so a value
 * past an int4 / int2 range (`{ id: 10000000000 }`, a `$search` prefix bound
 * up to `Number.MAX_SAFE_INTEGER`) would raise 22003 instead of comparing;
 * int2 / int4 against int8 are btree cross-type operators, so the column's
 * index still serves the comparison. A fractional operand keeps `?`.
 */
export function integerOperandPlaceholder(
  narrowIntColumns: ReadonlySet<string>,
): (field: string, value: unknown) => string {
  return (field, value) =>
    narrowIntColumns.has(field) && (Number.isInteger(value) || typeof value === "bigint")
      ? "CAST(? AS BIGINT)"
      : "?";
}
