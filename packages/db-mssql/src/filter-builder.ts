import { exactKey, toDecimalString } from "@atscript/db";
import type { FilterExpr } from "@atscript/db";
import { buildWhere as _buildWhere } from "@atscript/db-sql-tools";
import type { TFilterVisitorOptions, TSqlFragment } from "@atscript/db-sql-tools";

import { mssqlDialect } from "./dialect";

export type { TSqlFragment };

/** The largest precision of a T-SQL DECIMAL. */
const MAX_PRECISION = 38;

/**
 * Translates a filter expression into a parameterized T-SQL WHERE clause
 * (`?` placeholders; the driver numbers them).
 *
 * Relational predicates (`$some` / `$none`) render as correlated `EXISTS`
 * subqueries referencing the outer table by `opts.qualifier` (default: the
 * source table) — a statement with an aliased FROM must pass its alias.
 */
export function buildWhere(filter: FilterExpr, opts?: TFilterVisitorOptions): TSqlFragment {
  return _buildWhere(mssqlDialect, filter, opts);
}

/**
 * The `placeholder` of a table's filters (`TFilterVisitorOptions`): a
 * numeric comparand on one of `decimalColumns` binds as
 * `CAST(? AS DECIMAL(38, s))`, `s` being the scale of its exact value
 * (capped at what 38 digits leave after its integer digits), or as
 * `CAST(? AS FLOAT)` past 38 integer digits. A bare parameter would be
 * converted to the column's own scale first (`d > '1.005'` misses 1.01 on a
 * `DECIMAL(10,2)`), and one past the column's range would fail with 8115.
 * Any other operand binds as `?`.
 */
export function decimalOperandPlaceholder(decimalColumns: {
  has(column: string): boolean;
}): (field: string, value: unknown) => string {
  return (field, value) => {
    if (!decimalColumns.has(field)) return "?";
    const key = exactKey(value);
    if (key === undefined) return "?";
    const digits = key.replace(/^-/, "");
    const point = digits.indexOf(".");
    const integerDigits = point < 0 ? digits.length : point;
    if (integerDigits > MAX_PRECISION) return "CAST(? AS FLOAT)";
    const scale = point < 0 ? 0 : digits.length - point - 1;
    return `CAST(? AS DECIMAL(${MAX_PRECISION}, ${Math.min(scale, MAX_PRECISION - integerDigits)}))`;
  };
}

/**
 * A decimal column's comparand (the `toStorage` of its `formatValue`) in
 * plain digits: `"1e-3"` → `"0.001"`, since SQL Server converts no exponent
 * from text to DECIMAL (error 8114). A write never carries one (the core
 * refuses it), and any other text is kept as is.
 */
export function plainDecimal(value: unknown): unknown {
  return typeof value === "string" ? toDecimalString(value) : value;
}
