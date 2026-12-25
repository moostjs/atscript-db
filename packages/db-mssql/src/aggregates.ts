import { exactKindOf } from "@atscript/db";
import type { DbControls, TDbFieldMeta, UniquSelect } from "@atscript/db";
import { resolveAlias } from "@atscript/db/agg";
import type { TDbAggregateFn } from "@atscript/db/agg";
import type { TAggregateSource } from "@atscript/db-sql-tools";

import { exactTextSql } from "./decimal-read";
import { mssqlTypeFromField } from "./type-mapper";

/** The exact sum (and `long` average) of whole numbers: no INT / BIGINT overflow (8115). */
const WHOLE_SUM = "DECIMAL(38, 0)";

/** A `DECIMAL(p, s)` / `NUMERIC(p, s)` type: its precision and scale. */
const DECIMAL_TYPE = /^(?:DECIMAL|NUMERIC)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)$/i;

/**
 * The argument of a decimal column's `avg`: SQL Server averages a
 * `DECIMAL(p, s)` at scale `max(s, 6)`, so the column is first widened to 4
 * more decimals than it has (as MySQL averages), as far as its integer digits
 * leave room in 38 — `AVG` of `0.00000000` and `0.00000005` is `0.000000025`.
 * A column of unknown type (a view) or one that has no room averages as is.
 */
function decimalAvgArg(arg: string, field: TDbFieldMeta | undefined): string {
  const match = field && DECIMAL_TYPE.exec(mssqlTypeFromField(field).trim());
  if (!match) return arg;
  const precision = Number(match[1]);
  const scale = Number(match[2] ?? 0);
  const widened = Math.min(scale + 4, 38 - (precision - scale));
  return widened > Math.max(scale, 6) ? `CAST(${arg} AS DECIMAL(38, ${widened}))` : arg;
}

/** Whether `field` is stored as a BIGINT (int64 / uint32 / uint64, timestamps, increments, `@db.mssql.type`). */
function storedAsBigint(field: TDbFieldMeta | undefined): boolean {
  return field !== undefined && /^BIGINT\b/i.test(mssqlTypeFromField(field));
}

/**
 * The argument of aggregate `fn` over the rendered column `arg`
 * (`SqlDialect.aggregateArg`), rule 7:
 *
 * - `sum` of a `long` or of a column stored as BIGINT: `DECIMAL(38, 0)`;
 *   of a `decimal`: as is (its own DECIMAL); of any other number: `FLOAT`
 *   — no INT or BIGINT sum overflows;
 * - `avg` of a `long`: `DECIMAL(38, 0)` (6 decimals, as on the Java
 *   adapter); of a `decimal`: with 4 more decimals ({@link decimalAvgArg});
 *   of anything else: `FLOAT`, so an average of whole numbers keeps its
 *   fraction;
 * - `min` / `max` of a boolean: `TINYINT` (SQL Server has no `MIN(bit)`;
 *   the core reads 0 / 1 back as booleans);
 * - anything else as is.
 *
 * A view knows no field (`src.exact` only), so a BIGINT `number` column
 * there sums as `FLOAT` — the same JS number below 2^53.
 */
export function mssqlAggregateArg(fn: TDbAggregateFn, arg: string, src: TAggregateSource): string {
  switch (fn) {
    case "sum": {
      if (src.exact === "decimal") return arg;
      return `CAST(${arg} AS ${src.exact === "long" || storedAsBigint(src.field) ? WHOLE_SUM : "FLOAT"})`;
    }
    case "avg": {
      if (src.exact === "decimal") return decimalAvgArg(arg, src.field);
      return `CAST(${arg} AS ${src.exact === "long" ? WHOLE_SUM : "FLOAT"})`;
    }
    case "min":
    case "max": {
      return src.field?.designType === "boolean" ? `CAST(${arg} AS TINYINT)` : arg;
    }
    default: {
      return arg;
    }
  }
}

/**
 * The SELECT-list output of aggregate `fn` (`SqlDialect.aggregateResult`):
 * a `decimal` or `long` value other than a count leaves the server as its
 * exact text (`exactTextSql`) — the driver reads DECIMAL as a lossy JS
 * number. The shared builder keeps the bare `expr` for ORDER BY and HAVING.
 */
export function mssqlAggregateResult(
  fn: TDbAggregateFn,
  expr: string,
  src: TAggregateSource,
): string {
  if (!src.exact || fn === "count" || fn === "countDistinct") return expr;
  return exactTextSql(expr, src.field && mssqlTypeFromField(src.field));
}

/**
 * `countDistinct` over several rendered columns
 * (`SqlDialect.countDistinctColumns`): the distinct `JSON_ARRAY`s of the
 * rows whose columns are all set (`JSON_ARRAY` drops a NULL member), `when`
 * (a conditional aggregate's test) first. The JSON text compares in the
 * database collation, like the one-field `COUNT(DISTINCT x)`.
 */
export function mssqlCountDistinctColumns(columns: readonly string[], when?: string): string {
  const guard = [...(when ? [when] : []), ...columns.map((c) => `${c} IS NOT NULL`)].join(" AND ");
  return `COUNT(DISTINCT CASE WHEN ${guard} THEN JSON_ARRAY(${columns.join(", ")}) END)`;
}

/** The aggregates whose value is one of their source's values, or its exact sum / average. */
const VALUE_FNS: ReadonlySet<string> = new Set(["sum", "avg", "min", "max"]);

/**
 * The aliases of one level's `sum`, `avg`, `min`, `max`, `first` and `last`
 * entries over a `decimal` or `long` source, each with that source's field.
 */
function exactAliasSources(select: UniquSelect | undefined): Map<string, TDbFieldMeta> {
  const out = new Map<string, TDbFieldMeta>();
  if (!select) return out;
  const add = (alias: string, column: string) => {
    const field = select.sources.get(column);
    if (field && exactKindOf(field.designType)) out.set(alias, field);
  };
  for (const expr of select.aggregates ?? []) {
    if (typeof expr.$field === "string" && VALUE_FNS.has(expr.$fn)) {
      add(resolveAlias(expr), expr.$field);
    }
  }
  for (const fl of select.firstLast ?? []) add(fl.alias, fl.column);
  return out;
}

/**
 * The aliases of both levels whose value is a `decimal` or `long` (the
 * core's alias kinds, read on the adapter side): the core passes their
 * `$having` comparands as exact text, which then binds through a DECIMAL
 * cast (`decimalOperandPlaceholder`), never as a bare parameter (which would
 * round to the expression's scale, or overflow).
 */
export function exactAliases(controls: DbControls): string[] {
  return [controls.$select, controls.$from?.$select].flatMap((select) =>
    Array.from(exactAliasSources(select).keys()),
  );
}

/**
 * The outermost level's dimension columns that hold a `decimal` or `long`,
 * each with its SQL Server type: they are selected bare (value order) and
 * once more as exact text (`textReads`), which the adapter swaps in.
 *
 * - one level: the `decimalColumns` of the table (a `long` reads exactly
 *   anyway);
 * - two levels: an inner group key that is one of them, or an inner exact
 *   alias (an inner decimal sum is a DECIMAL the driver would round).
 */
export function exactGroupKeys(
  controls: DbControls,
  decimalColumns: ReadonlyMap<string, string>,
): Map<string, string> {
  let input = decimalColumns;
  const inner = controls.$from;
  if (inner) {
    const columns = new Map<string, string>();
    for (const key of inner.$select?.asArray ?? []) {
      const type = decimalColumns.get(key);
      if (type !== undefined) columns.set(key, type);
    }
    for (const [alias, field] of exactAliasSources(inner.$select)) {
      columns.set(alias, mssqlTypeFromField(field));
    }
    input = columns;
  }
  const out = new Map<string, string>();
  for (const column of controls.$select?.asArray ?? []) {
    const type = input.get(column);
    if (type !== undefined) out.set(column, type);
  }
  return out;
}
