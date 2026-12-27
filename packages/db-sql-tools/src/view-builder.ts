import type {
  AtscriptQueryFieldRef,
  AtscriptQueryNode,
  TViewColumnMapping,
  TViewJoin,
  TViewPlan,
} from "@atscript/db";
import type { TDbAggregateFn } from "@atscript/db/agg";

import type { SqlDialect } from "./dialect";
import { havingGroupRef, orderKeySql } from "./dialect";
import { queryNodeToSql } from "./common";
import { renderAggCall } from "./agg";
import { renderArith, type TArithFailure } from "./arith";

/** {@link queryNodeToSql} with the dialect's string and boolean literals. */
function predicateSql(
  dialect: SqlDialect,
  node: AtscriptQueryNode,
  resolveFieldRef: (ref: AtscriptQueryFieldRef) => string,
): string {
  return queryNodeToSql(node, resolveFieldRef, dialect.stringLiteral, dialect.booleanLiteral);
}

/**
 * The SQL expression a view column reads: `"table"."column"` — the physical
 * source column resolved by `AtscriptDbView.getViewColumnMappings()` — or,
 * for a primitive leaf inside a JSON column (`mapping.json`), the dialect's
 * typed {@link SqlDialect.jsonExtract} over that column. Used for SELECT
 * columns, GROUP BY / HAVING dimensions and as an aggregate's source.
 *
 * @throws when the column reads a JSON leaf and the dialect has no `jsonExtract`.
 */
export function viewSourceExpr(dialect: SqlDialect, mapping: TViewColumnMapping): string {
  const col = `${dialect.quoteIdentifier(mapping.sourceTable)}.${dialect.quoteIdentifier(mapping.sourceColumn)}`;
  if (!mapping.json) {
    return col;
  }
  if (!dialect.jsonExtract) {
    throw new Error(
      `View column "${mapping.viewColumn}": JSON extraction is not supported by this adapter`,
    );
  }
  return dialect.jsonExtract(col, mapping.json.path, mapping.json.type);
}

/**
 * The SQL expression of one aggregate view column, e.g. `SUM("orders"."amount")`,
 * `COUNT(*)` or `COUNT(DISTINCT "orders"."customer_id")`, over
 * {@link viewSourceExpr}. The mapping's aggregate rules (`*` only for count, …)
 * are validated where the core builds it.
 *
 * A conditional aggregate (`aggFilter`, rendered with the view's predicate
 * resolver) aggregates `CASE WHEN <predicate> THEN <src> END` — NULL for the
 * rows the predicate rejects, which every aggregate skips:
 * - `COUNT(*)` → `COUNT(CASE WHEN p THEN 1 END)`;
 * - `countDistinct` → `COUNT(DISTINCT CASE WHEN p THEN src END)`, or with `FILTER (WHERE p)`
 *   where the dialect has it: SQLite's `CASE` loses the collation of the column;
 * - `sum` → `COALESCE(SUM(CASE WHEN p THEN src END), 0)` — a group with no
 *   matching row sums to 0, not NULL (MongoDB's `$sum` answer too);
 * - `avg` / `min` / `max` stay NULL when no row matches.
 *
 * A source column is the argument {@link SqlDialect.aggregateArg} makes of it
 * (the view knows its exact kind, not its field).
 */
export function viewAggExpr(
  dialect: SqlDialect,
  c: TViewColumnMapping,
  resolveFieldRef: (ref: AtscriptQueryFieldRef) => string,
): string {
  const star = c.aggField === "*";
  let src = star ? "*" : viewSourceExpr(dialect, c);
  if (!star && dialect.aggregateArg) {
    src = dialect.aggregateArg(c.aggFn as TDbAggregateFn, src, { exact: c.exact });
  }
  if (!c.aggFilter) {
    return renderAggCall(c.aggFn, src, c.viewColumn);
  }
  const predicate = predicateSql(dialect, c.aggFilter, resolveFieldRef);
  if (c.aggFn === "countDistinct" && dialect.conditionalAggregate === "filter") {
    return `${renderAggCall(c.aggFn, src, c.viewColumn)} FILTER (WHERE ${predicate})`;
  }
  const call = renderAggCall(
    c.aggFn,
    `CASE WHEN ${predicate} THEN ${star ? "1" : src} END`,
    c.viewColumn,
  );
  return c.aggFn === "sum" ? `COALESCE(${call}, 0)` : call;
}

/**
 * The SQL expression of a computed view column (`@db.compute`), evaluated in
 * IEEE double on every dialect: each field and literal leaf is cast with
 * {@link SqlDialect.castDouble} (a computed leaf is already a double and is
 * inlined); `+ - *` render as `(l op r)`, `/` as `(l / NULLIF(r, 0))` —
 * division by zero is NULL — unary minus as `(-x)`, `coalesce` as
 * `COALESCE(…)`. A leaf reads its column like the SELECT list does: an
 * aggregate's call ({@link viewAggExpr}) or a dimension's source
 * ({@link viewSourceExpr}). `byPath` holds the view's mappings by `viewPath`.
 *
 * In a `grouped` view a JSON-extracted dimension leaf reads `MIN(<extract>)`:
 * the extraction is a GROUP BY key, so every row of a group holds the same
 * value, but MySQL's ONLY_FULL_GROUP_BY rejects an expression over the raw
 * JSON column (which is not itself grouped) — the aggregate form is accepted
 * everywhere and yields that same value.
 *
 * @throws when the dialect has no `castDouble`, or a leaf names no column.
 */
export function viewComputeExpr(
  dialect: SqlDialect,
  c: TViewColumnMapping,
  byPath: ReadonlyMap<string, TViewColumnMapping>,
  resolveFieldRef: (ref: AtscriptQueryFieldRef) => string,
  grouped = false,
  cache = new Map<string, string>(),
): string {
  const cached = cache.get(c.viewPath);
  if (cached !== undefined) return cached;
  const fail = (reason: TArithFailure) =>
    new Error(
      reason === "no-cast"
        ? `View column "${c.viewColumn}": computed view columns are not supported by this adapter`
        : `View column "${c.viewColumn}": non-finite literal in @db.compute`,
    );
  const leaf = (field: string): string | { double: string } => {
    const mapping = byPath.get(field);
    if (!mapping) {
      throw new Error(`View column "${c.viewColumn}": "${field}" is not a column of the view`);
    }
    if (mapping.expr !== undefined) {
      return { double: viewComputeExpr(dialect, mapping, byPath, resolveFieldRef, grouped, cache) };
    }
    if (mapping.aggFn) return viewAggExpr(dialect, mapping, resolveFieldRef);
    const source = viewSourceExpr(dialect, mapping);
    return grouped && mapping.json ? `MIN(${source})` : source;
  };
  const sql = renderArith(dialect, c.expr!, leaf, fail, c.viewPath);
  cache.set(c.viewPath, sql);
  return sql;
}

/**
 * The `ON` clause of a first-row join (`join.first`): the joined row is the
 * one whose primary key equals the key of the FIRST matching target row —
 * a correlated scalar subquery
 * `"T"."id" = (SELECT "T"."id" FROM "table" AS "T" WHERE <condition> ORDER BY … LIMIT 1)`.
 * The inner `FROM` repeats the join's own target / alias text, so the
 * condition's refs to the joined scope bind to the inner row (SQL name
 * shadowing) while refs to the entry and earlier joins stay correlated to
 * the outer query. The ordering ends with the primary key, so the pick is
 * deterministic; NULL sorts first in `asc` (`nullsSortLargest` dialects
 * render `NULLS FIRST` / `NULLS LAST`). No window functions — SQLite, MySQL 8
 * and PostgreSQL render it alike; `SqlDialect.limitOne` replaces `LIMIT 1`,
 * and `SqlDialect.firstRowKey` the whole subquery inside the parentheses.
 */
function firstRowOn(
  dialect: SqlDialect,
  join: TViewJoin,
  target: string,
  condition: string,
  resolveFieldRef: (ref: AtscriptQueryFieldRef) => string,
): string {
  const first = join.first!;
  const key = resolveFieldRef({ type: join.targetType, field: first.key });
  const orderBy = first.order
    .map(({ ref, desc }) => orderKeySql(dialect, resolveFieldRef(ref), desc))
    .join(", ");
  const pick = dialect.firstRowKey
    ? dialect.firstRowKey(key, target, condition, orderBy)
    : `SELECT ${key} FROM ${target} WHERE ${condition} ORDER BY ${orderBy}${dialect.limitOne ?? " LIMIT 1"}`;
  return `${key} = (${pick})`;
}

/**
 * A view's source in `FROM` / `JOIN`: `"table"`; addressed by `scope` —
 * `"table" AS "Alias"` for a `@db.alias` target, and
 * `"schema"."table" AS "table"` for a source in a `@db.schema` on a
 * {@link SqlDialect.schemaQualified} dialect, so column refs keep their
 * bare `"table"."column"` form.
 */
function viewSource(
  dialect: SqlDialect,
  table: string,
  schema: string | undefined,
  scope: string,
): string {
  const qualified = schema !== undefined && dialect.schemaQualified === true;
  const name = qualified
    ? `${dialect.quoteIdentifier(schema)}.${dialect.quoteIdentifier(table)}`
    : dialect.quoteIdentifier(table);
  return qualified || scope !== table ? `${name} AS ${dialect.quoteIdentifier(scope)}` : name;
}

/**
 * Builds a CREATE VIEW statement from a view plan and column mappings:
 * `<dialect.createViewPrefix> <view> AS <buildViewSelect(…)>`.
 */
export function buildCreateView(
  dialect: SqlDialect,
  viewName: string,
  plan: TViewPlan,
  columns: TViewColumnMapping[],
  resolveFieldRef: (ref: AtscriptQueryFieldRef) => string,
): string {
  return `${dialect.createViewPrefix} ${dialect.quoteTable(viewName)} AS ${buildViewSelect(dialect, plan, columns, resolveFieldRef)}`;
}

/**
 * The SELECT of a managed view — the body of its CREATE VIEW, and the
 * inline definition a pruned view read selects from (with a
 * `AtscriptDbView.readPlan` variant's plan and columns), so the two can never
 * drift. Parameter-free: predicate literals are inlined.
 *
 * Joins render in declaration order — `JOIN` (inner, the default) or
 * `LEFT JOIN` for `kind: "left"`; a `@db.alias` target renders as
 * `JOIN "table" AS "Alias"` and is addressed by the alias everywhere else.
 * Column mappings carry PHYSICAL source names (the alias
 * name for an aliased join); `resolveFieldRef` renders predicate refs (join
 * ON, WHERE, HAVING fallbacks) as `"table"."column"`. The entry table and a
 * join target may be views.
 */
export function buildViewSelect(
  dialect: SqlDialect,
  plan: TViewPlan,
  columns: TViewColumnMapping[],
  resolveFieldRef: (ref: AtscriptQueryFieldRef) => string,
): string {
  const columnByPath = new Map(columns.map((c) => [c.viewPath, c]));
  const hasAggregates = columns.some((c) => c.aggFn);
  // Rendered computed columns by view path (inlined into dependents, reused in HAVING)
  const computedSql = new Map<string, string>();
  /** A column's SELECT expression: computed, aggregate or plain source. */
  const columnExpr = (c: TViewColumnMapping): string =>
    c.expr !== undefined
      ? viewComputeExpr(dialect, c, columnByPath, resolveFieldRef, hasAggregates, computedSql)
      : c.aggFn
        ? viewAggExpr(dialect, c, resolveFieldRef)
        : viewSourceExpr(dialect, c);

  // SELECT columns — wrap aggregate columns with their function
  const selectCols = columns
    .map((c) => `${columnExpr(c)} AS ${dialect.quoteIdentifier(c.viewColumn)}`)
    .join(", ");

  // FROM entry table
  let sql = `SELECT ${selectCols} FROM ${viewSource(dialect, plan.entryTable, plan.entrySchema, plan.entryTable)}`;

  // JOINs — declaration order; a later join may reference an earlier one
  for (const join of plan.joins) {
    const condition = predicateSql(dialect, join.condition, resolveFieldRef);
    const keyword = join.kind === "left" ? "LEFT JOIN" : "JOIN";
    const target = viewSource(dialect, join.targetTable, join.targetSchema, join.scope);
    const onClause = join.first
      ? firstRowOn(dialect, join, target, condition, resolveFieldRef)
      : condition;
    sql += ` ${keyword} ${target} ON ${onClause}`;
  }

  // WHERE filter
  if (plan.filter) {
    const whereClause = predicateSql(dialect, plan.filter, resolveFieldRef);
    sql += ` WHERE ${whereClause}`;
  }

  // GROUP BY + HAVING — only when aggregates are present
  if (hasAggregates) {
    const dimensionCols = columns.filter((c) => !c.aggFn && c.expr === undefined);
    if (dimensionCols.length > 0) {
      const groupByCols = dimensionCols.map((c) => viewSourceExpr(dialect, c)).join(", ");
      sql += ` GROUP BY ${groupByCols}`;
    }

    // HAVING — post-aggregation filter over logical view field names
    if (plan.having) {
      // Lower-cased: MySQL column names are case-insensitive.
      let grouped: Set<string> | undefined;
      const groupedColumns = (): Set<string> =>
        (grouped ??= new Set(
          dimensionCols.filter((c) => !c.json).map((c) => c.sourceColumn.toLowerCase()),
        ));
      const havingResolver = (ref: AtscriptQueryFieldRef): string => {
        const col = ref.type ? undefined : columnByPath.get(ref.field);
        if (!col) {
          return resolveFieldRef(ref);
        }
        if (col.expr !== undefined) {
          // Always the expression (it only holds aggregates and grouped
          // expressions): MySQL binds an unqualified HAVING name that matches a
          // GROUP BY column to that column, not to the SELECT alias.
          return columnExpr(col);
        }
        if (col.aggFn) {
          return viewAggExpr(dialect, col, resolveFieldRef);
        }
        const expr = viewSourceExpr(dialect, col);
        if (!col.json) {
          return expr;
        }
        // A JSON-extracted dimension reads its raw JSON column, which is not
        // itself in GROUP BY — see `havingGroupRef`. MySQL binds a bare HAVING
        // name that matches a GROUP BY column to that column, not the SELECT
        // alias, so an alias named like a grouped source column reads
        // `MIN(<extract>)` instead (one value per group).
        return dialect.bucketAliasInHaving && groupedColumns().has(col.viewColumn.toLowerCase())
          ? `MIN(${expr})`
          : havingGroupRef(dialect, expr, col.viewColumn);
      };

      const havingClause = predicateSql(dialect, plan.having, havingResolver);
      sql += ` HAVING ${havingClause}`;
    }
  }

  return sql;
}
