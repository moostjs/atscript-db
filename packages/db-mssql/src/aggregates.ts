import { exactKindOf, isPlainObject } from "@atscript/db";
import type { DbControls, TDbFieldMeta, UniquSelect } from "@atscript/db";
import { resolveAlias } from "@atscript/db/agg";
import type { TDbAggregateFn } from "@atscript/db/agg";
import type { TAggregateSource } from "@atscript/db-sql-tools";

import { exactTextSql, pickColumns } from "./decimal-read";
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
 * A column of unknown type (no field) or one that has no room averages as is.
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
export function storedAsBigint(field: TDbFieldMeta | undefined): boolean {
  return field !== undefined && /^BIGINT\b/i.test(mssqlTypeFromField(field));
}

/**
 * The field whose column holds the values of `field`: a view column's table
 * field (`viewSourceField`), whose annotations (`@db.column.precision`,
 * `@db.mssql.type`) a view field does not carry; else `field` itself.
 */
function storageField(field: TDbFieldMeta | undefined): TDbFieldMeta | undefined {
  return field?.viewSourceField ?? field;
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
 * A view's aggregate gets its source field from `aggregateSourceFields`
 * (views.ts), so the same rules apply there; an aggregate over a view's
 * column follows the column's table field ({@link storageField}); without a
 * field (a JSON leaf) only `src.exact` decides.
 */
export function mssqlAggregateArg(fn: TDbAggregateFn, arg: string, src: TAggregateSource): string {
  const field = storageField(src.field);
  switch (fn) {
    case "sum": {
      if (src.exact === "decimal") return arg;
      return `CAST(${arg} AS ${src.exact === "long" || storedAsBigint(field) ? WHOLE_SUM : "FLOAT"})`;
    }
    case "avg": {
      if (src.exact === "decimal") return decimalAvgArg(arg, field);
      return `CAST(${arg} AS ${src.exact === "long" ? WHOLE_SUM : "FLOAT"})`;
    }
    case "min":
    case "max": {
      return field?.designType === "boolean" ? `CAST(${arg} AS TINYINT)` : arg;
    }
    default: {
      return arg;
    }
  }
}

/**
 * Whether aggregate `fn` over a `decimal` or `long` source is exact too: its
 * value, exact sum or average — anything but a count.
 */
function exactFn(fn: string): boolean {
  return fn !== "count" && fn !== "countDistinct";
}

/**
 * The SELECT-list output of aggregate `fn` (`SqlDialect.aggregateResult`):
 * an exact one ({@link exactFn}) leaves the server as its exact text
 * (`exactTextSql`, by the type of its column's field, {@link storageField})
 * — the driver reads DECIMAL as a lossy JS number. The shared builder keeps
 * the bare `expr` for ORDER BY and HAVING.
 */
export function mssqlAggregateResult(
  fn: TDbAggregateFn,
  expr: string,
  src: TAggregateSource,
): string {
  if (!src.exact || !exactFn(fn)) return expr;
  const field = storageField(src.field);
  return exactTextSql(expr, field && mssqlTypeFromField(field));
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

/** The aggregates whose value is one of its column's own. */
const PICK_FNS = new Set(["min", "max", "first", "last"]);

/**
 * The aliases of one level's aggregates over a field (`first` / `last`
 * included) that `keep` accepts, each with its source field.
 */
function aliasSources(
  select: UniquSelect | undefined,
  keep: (fn: string, field: TDbFieldMeta) => boolean,
): Map<string, TDbFieldMeta> {
  const out = new Map<string, TDbFieldMeta>();
  if (!select) return out;
  const add = (fn: string, alias: string, column: string) => {
    const field = select.sources.get(column);
    if (field && keep(fn, field)) out.set(alias, field);
  };
  for (const expr of select.aggregates ?? []) {
    if (typeof expr.$field === "string") add(expr.$fn, resolveAlias(expr), expr.$field);
  }
  for (const fl of select.firstLast ?? []) add(fl.fn, fl.alias, fl.column);
  return out;
}

/**
 * The aliases of one level's `sum`, `avg`, `min`, `max`, `first` and `last`
 * entries over a `decimal` or `long` source, each with that source's field.
 */
function exactAliasSources(select: UniquSelect | undefined): Map<string, TDbFieldMeta> {
  return aliasSources(select, (fn, field) => exactFn(fn) && !!exactKindOf(field.designType));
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
  const inner = controls.$from;
  if (!inner) return pickColumns(decimalColumns, controls.$select?.asArray);
  const innerColumns = pickColumns(decimalColumns, inner.$select?.asArray);
  for (const [alias, field] of exactAliasSources(inner.$select)) {
    innerColumns.set(alias, mssqlTypeFromField(field.viewSourceField ?? field));
  }
  return pickColumns(innerColumns, controls.$select?.asArray);
}

/** The operators whose operand is compared with the values (each `$in` / `$nin` item). */
const COMPARE_OPS = new Set(["$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin"]);

/** A `$having` entry (a bare value or an operator map) with `format` applied to each comparand. */
function formatEntry(value: unknown, format: (value: unknown) => unknown): unknown {
  if (!isPlainObject(value)) return format(value);
  const out: Record<string, unknown> = {};
  for (const [op, operand] of Object.entries(value)) {
    if (!COMPARE_OPS.has(op)) out[op] = operand;
    else out[op] = Array.isArray(operand) ? operand.map(format) : format(operand);
  }
  return out;
}

/** `having` with each entry of a key in `formats` formatted by it; `$and` / `$or` / `$not` walked. */
function formatComparands(
  having: unknown,
  formats: ReadonlyMap<string, (value: unknown) => unknown>,
): unknown {
  if (!isPlainObject(having)) return having;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(having)) {
    if (key === "$and" || key === "$or") {
      out[key] = (value as unknown[]).map((f) => formatComparands(f, formats));
    } else if (key === "$not") {
      out[key] = formatComparands(value, formats);
    } else {
      const format = formats.get(key);
      out[key] = format ? formatEntry(value, format) : value;
    }
  }
  return out;
}

/**
 * `controls` with every `$having` comparand of a `min` / `max` / `first` /
 * `last` alias — of either level, the inner ones read as columns outside —
 * written by its column's `toStorage` (`MssqlAdapter.formatValue`), as a row
 * filter on that column writes it. A text column that holds other values
 * too (a union of primitives) so compares a number as its text, as its
 * filter does: bound as a number, SQL Server would convert the column's text
 * instead (error 245 on a value that is no number).
 */
export function pickComparands(
  controls: DbControls,
  toStorage: (field: TDbFieldMeta) => ((value: unknown) => unknown) | undefined,
): DbControls {
  if (!controls.$having && !controls.$from?.$having) return controls;
  const formats = new Map<string, (value: unknown) => unknown>();
  for (const select of [controls.$from?.$select, controls.$select]) {
    for (const [alias, field] of aliasSources(select, (fn) => PICK_FNS.has(fn))) {
      const format = toStorage(field);
      if (format) formats.set(alias, format);
    }
  }
  if (formats.size === 0) return controls;
  const rewrite = (having: unknown) => formatComparands(having, formats) as DbControls["$having"];
  const out = { ...controls };
  if (out.$having) out.$having = rewrite(out.$having);
  if (out.$from?.$having) out.$from = { ...out.$from, $having: rewrite(out.$from.$having) };
  return out;
}
