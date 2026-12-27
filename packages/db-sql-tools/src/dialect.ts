import { searchTermIntegerRanges } from "@atscript/db";
import type {
  DbControls,
  TDbFieldMeta,
  TDbIndexField,
  TDbReadLock,
  TExactKind,
  TResolvedBucket,
  TViewJsonType,
} from "@atscript/db";
import type { TDbAggregateFn } from "@atscript/db/agg";
import type { NullsPlacement } from "@uniqu/core";

export interface TSqlFragment {
  sql: string;
  params: unknown[];
}

/**
 * What an aggregate reads, as {@link SqlDialect.aggregateArg} and
 * {@link SqlDialect.aggregateResult} see it.
 */
export interface TAggregateSource {
  /**
   * The source column's field: known in grouped queries (a single-field
   * aggregate, a `first` / `last`), never in a view.
   */
  field?: TDbFieldMeta;
  /** The source's exact kind (`decimal` / `long`), in grouped queries and views alike. */
  exact?: TExactKind;
}

/** `$geoWithin` circle: `[lng, lat]` center + radius in meters (core-validated). */
export interface TGeoCircle {
  center: [number, number];
  radius: number;
}

export interface SqlDialect {
  /** Quotes a column/table name */
  quoteIdentifier(name: string): string;
  /** Quotes a possibly schema-qualified table name */
  quoteTable(name: string): string;
  /**
   * What follows `INSERT INTO <table>` for `rows` rows that name no column at
   * all, so that every column gets its default. Omitted: `DEFAULT VALUES`
   * (one row).
   */
  insertDefaults?(rows: number): string;
  /**
   * SQL literal for unlimited LIMIT (SQLite: '-1', MySQL: '18446744073709551615'),
   * rendered for a skip without a limit. A dialect that sets {@link paging}
   * never uses it (any value will do, e.g. `""`).
   */
  unlimitedLimit: string;
  /**
   * The row paging of a read — what follows its ORDER BY in
   * {@link buildSelect}, the grouped, geo and vector search reads — as text
   * AND params, for an engine that binds the offset first (T-SQL:
   * `[ ORDER BY (SELECT NULL)] OFFSET ? ROWS[ FETCH NEXT ? ROWS ONLY]`,
   * params `[skip, limit]`). Called only when `limit` or `skip` is set.
   * `ordered` is whether the read rendered an ORDER BY (T-SQL's OFFSET needs
   * one). `limit` is at least 1: an adapter whose dialect has `paging`
   * answers `$limit: 0` itself, without a query (`FETCH NEXT 0` is an error
   * on SQL Server). Omitted: ` LIMIT ?` / ` OFFSET ?` (a skip without a limit
   * gets ` LIMIT <unlimitedLimit>`), params `[limit, skip]`.
   */
  paging?(limit: number | undefined, skip: number | undefined, ordered: boolean): TSqlFragment;
  /**
   * The parameter-free clause that keeps the first row of an ordered
   * subquery — a view's first-row join, inlined in its DDL. Omitted:
   * `" LIMIT 1"` (T-SQL: `" OFFSET 0 ROWS FETCH NEXT 1 ROWS ONLY"`).
   */
  limitOne?: string;
  /**
   * The SELECT of a view's first-row join that reads the key of the first
   * matching target row — inside the parentheses of `<key> = (…)` in the
   * join's `ON` — for an engine that refuses `ORDER BY` / `LIMIT` in a
   * correlated subquery (`SELECT FIRST_VALUE(<key> ORDER BY <orderBy>) FROM
   * <target> WHERE <condition>`). `key` is the target's quoted key column,
   * `target` the join's own `FROM` text (`"issues" AS "Oldest"`), `condition`
   * the join condition and `orderBy` the rendered ORDER BY list (ending with
   * the key); all parameter-free. Omitted: `SELECT <key> FROM <target> WHERE
   * <condition> ORDER BY <orderBy>` + {@link limitOne}.
   */
  firstRowKey?(key: string, target: string, condition: string, orderBy: string): string;
  /**
   * What a SELECT that reads no table ends with, for an engine whose SELECT
   * needs a FROM (`" FROM DUMMY"`): the count of an ungrouped aggregate
   * ({@link buildAggregateCount}) and {@link buildKeyViolationCount}.
   * Omitted: none.
   */
  dummyFrom?: string;
  /**
   * The ORDER BY of a window whose rows nothing orders, for an engine that
   * requires one (T-SQL `ROW_NUMBER()`: `" ORDER BY (SELECT NULL)"`).
   * Omitted: none.
   */
  emptyOrderBy?: string;
  /**
   * The frame clause of an ordered `FIRST_VALUE` window (the `first` / `last`
   * aggregates), appended inside `OVER (…)` after the ORDER BY list, for an
   * engine whose default `RANGE` frame cannot take every ORDER BY key (T-SQL:
   * `" ROWS UNBOUNDED PRECEDING"` — `RANGE` fails on an `NVARCHAR(MAX)` key;
   * `ROWS` reads the same first value). Omitted: the default frame.
   */
  orderedWindowFrame?: string;
  /**
   * The table hint of a locking read, rendered right after the table name in
   * FROM (T-SQL: `" WITH (UPDLOCK, ROWLOCK)"`) instead of the trailing
   * {@link readLockSql} clause. Only a plain table source carries it (a lock
   * is refused on views). Omitted: the trailing `FOR UPDATE` / `FOR SHARE` …
   */
  readLockHint?(lock: TDbReadLock): string;
  /** The words of a shared row lock in {@link readLockSql}. Omitted: `FOR SHARE`. */
  shareLock?: string;
  /**
   * The words after the row lock of a read that skips locked rows, in
   * {@link readLockSql} (`IGNORE LOCKED`). Omitted: `SKIP LOCKED`.
   */
  skipLocked?: string;
  /**
   * Renders a string as an SQL string literal inlined into SQL text (view
   * predicates, JSON paths, defaults): `sqlStringLiteral` (quotes doubled),
   * or — for a dialect whose literals treat `\` as an escape (MySQL) — one
   * that escapes it too. Omitted: `sqlStringLiteral`.
   */
  stringLiteral?: (value: string) => string;
  /**
   * Renders a boolean inlined into a view predicate, for an engine without
   * boolean literals (T-SQL: `1` / `0`). Omitted: `true` / `false`.
   */
  booleanLiteral?: (value: boolean) => string;
  /**
   * The optimizer hint asking the engine to MERGE the derived table `alias`
   * into the SELECT reading it (MySQL: `/*+ MERGE(\`alias\`) *\/`) — carried
   * by pruned view reads (`viewReadSource`), so the inline definition merges
   * even in a session with `derived_merge=off`. Omitted: no hint.
   */
  derivedMergeHint?(alias: string): string;
  /** Convert JS value to SQL-bindable param for DML */
  toValue(value: unknown): unknown;
  /** Convert JS value to SQL-bindable param for filters (lighter) */
  toParam(value: unknown): unknown;
  /** Handle $regex filter */
  regex(quotedCol: string, value: unknown): TSqlFragment;
  /**
   * A `$in` (`negated`: `$nin`) over the quoted column `quotedCol` and its
   * non-empty `values` (already through {@link toParam}) — `$or` equalities
   * on one field arrive merged into one `$in` — for an engine that caps the
   * bind parameters of a statement (SQL Server: 2100) — a long list as
   * `<col> [NOT] IN (SELECT value FROM OPENJSON(?))`, one param. The dialect
   * picks the length from which it renders its own form, and returns
   * `undefined` for a shorter list. The filter's `placeholder` option does
   * not apply to its params. Omitted or `undefined`: `<col> [NOT] IN (?, …)`.
   */
  inList?(quotedCol: string, values: unknown[], negated: boolean): TSqlFragment | undefined;
  /**
   * The canonical decimal text of an integer column (`29461277`, `-12` — no
   * `.0`, no exponent), as an SQL expression over the quoted column. Backs
   * `$regex` on integer fields. Defaults to `CAST(<col> AS TEXT)`.
   */
  integerText?(quotedExpr: string): string;
  /**
   * Handle `$geoWithin` filter — circle search on a `db.geoPoint` column.
   * The circle is pre-validated by the core layer (`center` is a `[lng, lat]`
   * tuple, `radius` a positive number of meters). Dialects without native geo
   * support omit this; the filter visitor then throws `GEO_NOT_SUPPORTED`.
   */
  geoWithin?(quotedCol: string, circle: TGeoCircle): TSqlFragment;
  /**
   * Calendar-bucket label expression over one column: TEXT `'YYYY-MM-DD'`
   * (the local calendar date of the bucket's first day in `b.tz`; for unit
   * `hour`, `'YYYY-MM-DDTHH:00'`, the local wall-clock hour — truncate the
   * zone's wall time, never the UTC instant), or NULL for a NULL source or
   * one outside `[BUCKET_MIN_INSTANT, BUCKET_MAX_INSTANT)`.
   * `quotedCol` is already quoted; `b.fd` identifies the storage kind.
   *
   * The expression must be PARAMETER-FREE — inline the zone with
   * `sqlTimeZoneLiteral(b.tz)` and the unit / week start as literals (the
   * shared builders assert them against their closed sets first) — because
   * the builders render it in SELECT, GROUP BY and HAVING and PostgreSQL
   * matches GROUP BY expressions structurally (and the bind-parameter order
   * must not change). Dialects without calendar buckets omit this; the
   * builders then throw `BUCKET_NOT_SUPPORTED`.
   */
  calendarBucket?(quotedCol: string, b: TResolvedBucket): string;
  /**
   * HAVING references a calendar bucket — and a view's JSON-extracted
   * dimension ({@link jsonExtract}) — by its quoted SELECT alias instead of
   * re-rendering the expression (the aggregate count query's inner SELECT
   * lists `<bucket expr> AS alias`, so the alias exists there too).
   *
   * MySQL needs this: the bucket expression reads the raw source column, which
   * is not itself in GROUP BY (only the expression is), so HAVING rejects it
   * (`ER_BAD_FIELD_ERROR … in 'having clause'`), while MySQL does resolve
   * SELECT aliases in HAVING. PostgreSQL is the opposite (no SELECT aliases in
   * HAVING), so dialects that omit this keep the expression form. Aggregate
   * aliases are unaffected — they always render as the inlined aggregate call.
   */
  bucketAliasInHaving?: boolean;
  /**
   * Typed extraction of one primitive leaf inside a JSON column — how a view
   * field that references a descendant of a `@db.json` column reads it.
   *
   * Semantics (identical on every dialect): the result is the declared
   * primitive, or NULL when the path is missing, the value is JSON `null`, or
   * the value has another JSON type — never a coercion (the JSON string
   * `"5"` is NULL for a `number` leaf). Numbers come back as doubles (integers
   * beyond 2^53 lose precision); booleans as the dialect's boolean
   * representation (0/1 where booleans are integers).
   *
   * `quotedCol` is already quoted (`"table"."column"`); `path` holds the
   * segments below it. The expression must be PARAMETER-FREE — it renders in
   * CREATE VIEW DDL, repeated in SELECT, GROUP BY, HAVING and aggregate
   * arguments. Quote every segment via {@link quotedJsonPathSegments}.
   * Dialects without JSON extraction omit this; view sync then fails with
   * `JSON extraction is not supported by this adapter`.
   */
  jsonExtract?(quotedCol: string, path: readonly string[], type: TViewJsonType): string;
  /**
   * Schema sync's copy out of a JSON text column ({@link buildJsonColumnCopy}):
   * the value at `path` as text — a JSON string unquoted, a
   * number / boolean as its JSON text (SQLite: as the SQL value), an object
   * or array as JSON text; NULL when the path is missing or the value is JSON
   * `null`. A malformed JSON column value makes the statement fail.
   * Parameter-free; dialects without it cannot run that copy.
   */
  jsonExtractText?(quotedCol: string, path: readonly string[]): string;
  /**
   * The value at `path` as JSON (for a JSON column), NULL when missing or
   * JSON `null` — see {@link jsonExtractText}.
   */
  jsonExtractValue?(quotedCol: string, path: readonly string[]): string;
  /**
   * A text column's value as JSON text ({@link buildJsonifyText}): a valid
   * JSON value is kept, any other text becomes a JSON
   * string (`abc` → `"abc"`). Parameter-free.
   */
  jsonFromText?(quotedCol: string): string;
  /**
   * `expr` cast to an IEEE double — how a computed view column
   * (`@db.compute`) evaluates every field / literal leaf, so `7 / 2 = 3.5`
   * everywhere (no integer division, no DECIMAL rounding): SQLite
   * `CAST(x AS REAL)`, MySQL `CAST(x AS DOUBLE)`, PostgreSQL
   * `CAST(x AS DOUBLE PRECISION)`. Parameter-free. Dialects without it fail
   * view sync with `computed view columns are not supported by this adapter`.
   */
  castDouble?(expr: string): string;
  /**
   * The aggregate functions that stand in for `MIN` / `MAX` over a BOOLEAN
   * column on an engine that has no `MIN(boolean)` (PostgreSQL: `BOOL_AND` /
   * `BOOL_OR`). Absent: `MIN` / `MAX` apply to booleans as to any column.
   */
  booleanAggregates?: { min: string; max: string };
  /**
   * The argument aggregate `fn` gets over the rendered column `arg` of
   * source `src`, for an engine whose aggregate takes or returns the wrong
   * type as stored (T-SQL: `AVG` of an INT is an INT, `SUM` of an INT
   * overflows at 2^31, `MIN` of a BIT is an error — `CAST(arg AS FLOAT)`,
   * `CAST(arg AS BIGINT)`, `CAST(arg AS TINYINT)`). Applies to grouped
   * queries (single-field aggregates, the `MIN` pick of a `first` / `last`
   * without {@link anyValue}) and view aggregates; not to `*` nor to
   * arithmetic arguments (already doubles, {@link castDouble}). Omitted: `arg`.
   */
  aggregateArg?(fn: TDbAggregateFn, arg: string, src: TAggregateSource): string;
  /**
   * The SELECT-list output of aggregate `fn` (`expr`, the rendered call) over
   * source `src` in a grouped query, for a value the driver cannot read
   * exactly (T-SQL: a DECIMAL sum as `CONVERT(VARCHAR(48), expr)`, since the
   * driver reads DECIMAL as a JS number). ORDER BY and HAVING keep the
   * unwrapped `expr` — value order, never text order. Only the outermost
   * level of a two-level aggregate wraps; views never do. Omitted: `expr`.
   */
  aggregateResult?(fn: TDbAggregateFn, expr: string, src: TAggregateSource): string;
  /**
   * Renders the "any value of the group" pick over an already rendered column
   * — what a `first` / `last` derived column (constant within its group)
   * aggregates through — for the column's source `field` (`undefined` when
   * unknown). The dialect picks the cheapest aggregate its engine has for the
   * column's type: a streaming `MIN` where one exists, a type-agnostic form
   * only where it does not (PostgreSQL: `MIN` for ordered types, `BOOL_AND`
   * for a boolean, `(ARRAY_AGG(x))[1]` for uuid, bytea, point, json, …).
   * Absent: `MIN(x)`.
   */
  anyValue?(expr: string, field: TDbFieldMeta | undefined): string;
  /**
   * How a conditional aggregate (`$where`) renders its condition — a boolean
   * column of the aggregate's row source, already quoted:
   * - `"filter"` — `SUM(x) FILTER (WHERE "c")` (PostgreSQL, SQLite 3.30+);
   * - `"case"` — the argument is `CASE WHEN "c" THEN x END` (`COUNT(*)` →
   *   `COUNT(CASE WHEN "c" THEN 1 END)`) — MySQL.
   *
   * Absent: the builders reject a condition (`AGG_WHERE_NOT_SUPPORTED`).
   */
  conditionalAggregate?: "filter" | "case";
  /**
   * A rendered predicate as a value, for an engine without boolean values
   * (T-SQL: `CASE WHEN <predicate> THEN 1 ELSE 0 END`): the condition column
   * of a conditional aggregate, and the leading NULL-ness key of
   * {@link nullsOrderSql}. Omitted: `(<predicate>)`. Pairs with {@link truthy}.
   */
  predicateValue?(predicate: string): string;
  /**
   * The condition a conditional aggregate tests, over its quoted condition
   * column (T-SQL: `<column> = 1`) — what `CASE WHEN …` and
   * {@link countDistinctColumns}' `when` get. Omitted: the bare column.
   */
  truthy?(column: string): string;
  /**
   * `COUNT(DISTINCT …)` over several already rendered columns: the number of
   * distinct combinations, a row with ANY NULL column not counted. `when`
   * (a rendered condition, `"case"` dialects only) gates each column.
   * MySQL: `COUNT(DISTINCT a, b)`; PostgreSQL: a row value guarded by
   * `IS NOT NULL` (a row with a NULL field is not NULL itself); SQLite:
   * `json_array(a, b)`, guarded the same way.
   *
   * Absent: the builders reject a field list (`AGG_FIELD_LIST_NOT_SUPPORTED`).
   */
  countDistinctColumns?(columns: readonly string[], when?: string): string;
  /**
   * `true` when every column of a derived table needs a name (T-SQL): the
   * grouped count query's inner SELECT then lists `1 AS "_g"` /
   * `COUNT(*) AS "_n"` instead of bare `1` / `COUNT(*)`.
   */
  namedDerivedColumns?: boolean;
  /**
   * Maps a driver error to the `DbError` it means — a numeric overflow or
   * out-of-range value (`arithOverflowError` when the query has arithmetic
   * expressions, else `numericOutOfRangeError`), an unknown calendar-bucket
   * zone — or `undefined` to let it propagate unchanged. `arithmetic` is
   * whether the query selects any arithmetic expression. Run by
   * {@link mapQueryErrors} for grouped queries; an adapter may run it for
   * its other statements too (`arithmetic: false`).
   */
  mapQueryError?(error: unknown, arithmetic: boolean): Error | undefined;
  /**
   * `true` when the database sorts NULL as the LARGEST value (PostgreSQL):
   * first-row join order keys then render `ASC NULLS FIRST` /
   * `DESC NULLS LAST`, keeping the uniform "NULL is the smallest value"
   * ordering SQLite, MySQL and MongoDB have natively.
   */
  nullsSortLargest?: boolean;
  /**
   * `true` when the engine accepts `NULLS FIRST` / `NULLS LAST` on an
   * `ORDER BY` key (PostgreSQL, SQLite ≥ 3.30). Without it a requested NULL
   * placement that differs from the native one renders as an extra
   * `(<expr> IS NULL)` key ({@link nullsOrderSql}).
   */
  nullsPlacementSyntax?: boolean;
  /** e.g. 'CREATE VIEW IF NOT EXISTS' or 'CREATE OR REPLACE VIEW' */
  createViewPrefix: string;
  /**
   * `true` when a table's `@db.schema` qualifies its name (PostgreSQL
   * schemas, MySQL databases): a managed view then reads a source in one as
   * `"schema"."table" AS "table"`. SQLite ignores `@db.schema`.
   */
  schemaQualified?: boolean;
  /**
   * The placeholder of a comparison operand on a RELATED table's column in a
   * relational predicate, where the column's type is not known (`CAST(? AS
   * BIGINT)` for a large integer on PostgreSQL); one param either way.
   * Omitted: `?`.
   */
  relatedPlaceholder?: (value: unknown) => string;
  /** Returns a parameter placeholder for the given 1-based index. When absent, '?' is used. */
  paramPlaceholder?: (index: number) => string;
}

/**
 * Replaces positional `?` placeholders with dialect-specific numbered placeholders
 * (e.g. `$1, $2, ...` for PostgreSQL). No-op when `dialect.paramPlaceholder` is not set.
 * Needs only `paramPlaceholder`, so a driver can number a statement without a
 * full dialect (SQL Server: `?` → `@p1, @p2, ...`).
 *
 * Only a `?` in plain SQL text is a placeholder: one inside a string literal
 * (`'…'`, `E'…'`, `$tag$…$tag$`), a quoted identifier (`"…"`) or a comment
 * (`-- …`, `/* … *\/`) is left alone, and so are PostgreSQL's jsonb operators
 * `?|` / `?&` (a placeholder directly followed by `|` / `&` is only ever
 * `?||` / `?&&`, the concatenation / overlap). `??` is an escaped literal
 * `?` — how a builder writes the bare jsonb `?` operator and any other
 * operator that contains `?` (`@?` → `@??`, `?#` → `??#`, `?-` → `??-`).
 * Block comments nest, as in PostgreSQL.
 */
export function finalizeParams(
  dialect: Pick<SqlDialect, "paramPlaceholder">,
  fragment: TSqlFragment,
): TSqlFragment {
  const placeholder = dialect.paramPlaceholder;
  if (!placeholder) {
    return fragment;
  }
  const s = fragment.sql;
  // Fast exit: no `?` at all — nothing to number.
  if (s.indexOf("?") === -1) {
    return fragment;
  }
  let out = "";
  let last = 0;
  let idx = 0;
  const n = s.length;
  let i = 0;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === QMARK) {
      const next = s.charCodeAt(i + 1);
      if (next === QMARK) {
        // `??` → a literal `?` (escaped jsonb operator).
        out += s.slice(last, i + 1);
        last = i + 2;
        i += 2;
      } else if (
        (next === PIPE && s.charCodeAt(i + 2) !== PIPE) ||
        (next === AMP && s.charCodeAt(i + 2) !== AMP)
      ) {
        i += 2; // jsonb `?|` / `?&` operator — kept as is
      } else {
        out += s.slice(last, i) + placeholder(++idx);
        last = ++i;
      }
    } else if (c === DQUOTE) {
      i = skipQuotedIdentifier(s, i);
    } else if (c === SQUOTE) {
      i = skipStringLiteral(s, i);
    } else if (c === DASH && s.charCodeAt(i + 1) === DASH) {
      const end = s.indexOf("\n", i + 2);
      i = end === -1 ? n : end + 1;
    } else if (c === SLASH && s.charCodeAt(i + 1) === STAR) {
      i = skipBlockComment(s, i);
    } else if (c === DOLLAR) {
      i = skipDollarQuoted(s, i);
    } else {
      i++;
    }
  }
  return { sql: last === 0 ? s : out + s.slice(last), params: fragment.params };
}

const QMARK = 63; // ?
const PIPE = 124; // |
const AMP = 38; // &
const BACKSLASH = 92;
const SQUOTE = 39;
const DQUOTE = 34;
const DASH = 45;
const SLASH = 47;
const STAR = 42;
const DOLLAR = 36;

/** Index just past the `"…"` identifier opening at `at` (`""` escapes a quote). */
function skipQuotedIdentifier(s: string, at: number): number {
  let i = at + 1;
  for (;;) {
    const end = s.indexOf('"', i);
    if (end === -1) return s.length;
    if (s.charCodeAt(end + 1) !== DQUOTE) return end + 1;
    i = end + 2;
  }
}

/**
 * Index just past the `'…'` literal opening at `at` (`''` escapes a quote; in
 * a PostgreSQL `E'…'` escape string a backslash escapes the next char too).
 */
function skipStringLiteral(s: string, at: number): number {
  const prev = at > 0 ? s.charCodeAt(at - 1) : 0;
  const escapes = (prev === 69 || prev === 101) && (at < 2 || !isIdentChar(s.charCodeAt(at - 2)));
  let i = at + 1;
  for (;;) {
    const end = s.indexOf("'", i);
    if (end === -1) return s.length;
    if (escapes) {
      // Count the backslashes right before the quote: an odd run escapes it.
      let k = end - 1;
      while (k > at && s.charCodeAt(k) === BACKSLASH) k--;
      if ((end - 1 - k) % 2 === 1) {
        i = end + 1;
        continue;
      }
    }
    if (s.charCodeAt(end + 1) !== SQUOTE) return end + 1;
    i = end + 2;
  }
}

/** Index just past the `/* … *\/` comment opening at `at` (comments nest, as in PostgreSQL). */
function skipBlockComment(s: string, at: number): number {
  let depth = 1;
  let i = at + 2;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === STAR && s.charCodeAt(i + 1) === SLASH) {
      i += 2;
      if (--depth === 0) return i;
    } else if (c === SLASH && s.charCodeAt(i + 1) === STAR) {
      depth++;
      i += 2;
    } else {
      i++;
    }
  }
  return s.length;
}

/**
 * Index just past the dollar-quoted string (`$$…$$`, `$tag$…$tag$`) opening at
 * `at`, or `at + 1` when the `$` opens none (a `$1` placeholder, a `$` inside
 * an identifier).
 */
function skipDollarQuoted(s: string, at: number): number {
  if (at > 0 && isIdentChar(s.charCodeAt(at - 1))) return at + 1;
  let j = at + 1;
  const first = s.charCodeAt(j);
  if (first !== DOLLAR) {
    // A tag starts with a letter or `_` (never a digit — that is `$1`).
    if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95)) {
      return at + 1;
    }
    while (j < s.length && isIdentChar(s.charCodeAt(j)) && s.charCodeAt(j) !== DOLLAR) j++;
    if (s.charCodeAt(j) !== DOLLAR) return at + 1;
  }
  const tag = s.slice(at, j + 1);
  const end = s.indexOf(tag, j + 1);
  return end === -1 ? s.length : end + tag.length;
}

function isIdentChar(c: number): boolean {
  return (
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36
  );
}

/**
 * The row paging of a read ({@link SqlDialect.paging}), its params pushed
 * onto the read's `params`: `""` when neither `limit` nor `skip` is set, else
 * the dialect's own, else ` LIMIT ?` and ` OFFSET ?`
 * (` LIMIT <unlimitedLimit> OFFSET ?` for a skip alone). `ordered`: whether
 * the read rendered an ORDER BY.
 */
export function pagingSql(
  dialect: SqlDialect,
  limit: number | undefined,
  skip: number | undefined,
  ordered: boolean,
  params: unknown[],
): string {
  if (limit === undefined && skip === undefined) return "";
  if (dialect.paging) {
    const page = dialect.paging(limit, skip, ordered);
    params.push(...page.params);
    return page.sql;
  }
  let sql = "";
  if (limit !== undefined) {
    sql += " LIMIT ?";
    params.push(limit);
  }
  if (skip !== undefined) {
    if (limit === undefined) sql += ` LIMIT ${dialect.unlimitedLimit}`;
    sql += " OFFSET ?";
    params.push(skip);
  }
  return sql;
}

/**
 * How HAVING references a grouped NON-column expression (a calendar bucket, a
 * view's JSON-extracted dimension): its quoted SELECT `alias` on dialects that
 * set {@link SqlDialect.bucketAliasInHaving}, else the expression itself.
 */
export function havingGroupRef(dialect: SqlDialect, expr: string, alias: string): string {
  return dialect.bucketAliasInHaving ? dialect.quoteIdentifier(alias) : expr;
}

/**
 * Runs `fn`, rethrowing a driver error as the `DbError`
 * {@link SqlDialect.mapQueryError} maps it to (any other error unchanged).
 * `controls` of the query tell whether it has arithmetic expressions.
 */
export async function mapQueryErrors<R>(
  dialect: SqlDialect,
  fn: () => Promise<R>,
  controls?: DbControls,
): Promise<R> {
  try {
    return await fn();
  } catch (error: unknown) {
    // Either level of a two-level aggregate may compute
    const arithmetic = [controls?.$select, controls?.$from?.$select].some(
      (select) => !!(select?.exprAggregates?.length || select?.exprs?.length),
    );
    throw dialect.mapQueryError?.(error, arithmetic) ?? error;
  }
}

/**
 * The `$nulls` entry of one `ORDER BY` key (`controls.$nulls` is keyed like
 * `controls.$sort`), or `undefined`.
 */
export function nullsPlacementOf(
  nulls: DbControls["$nulls"],
  key: string,
): NullsPlacement | undefined {
  if (!nulls) return undefined;
  const map = nulls as Record<string, NullsPlacement | undefined>;
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/**
 * One `ORDER BY` key with a requested NULL placement. Without `nulls`, the
 * plain `<expr> ASC|DESC` (the engine's native placement). With it:
 *
 * - the engine's native placement already matches (NULL is the smallest
 *   value — `ASC` → first, `DESC` → last — unless
 *   {@link SqlDialect.nullsSortLargest}, where it is the opposite) → the plain
 *   key, so an index on `expr` still serves the order;
 * - else `<expr> ASC|DESC NULLS FIRST|LAST` on a dialect with
 *   {@link SqlDialect.nullsPlacementSyntax} (or `nullsSortLargest`);
 * - else (MySQL) a leading NULL-ness key: `(<expr> IS NULL) DESC, <expr> DIR`
 *   for `first`, `(<expr> IS NULL) ASC, <expr> DIR` for `last`
 *   ({@link SqlDialect.predicateValue} renders the NULL-ness key when set).
 *
 * May render two comma-separated keys — only valid inside an `ORDER BY` list.
 * `nullTest` renders the `IS NULL` operand when it must differ from `expr`
 * (MySQL resolves a name inside an expression to a table column before a
 * SELECT alias, so a grouped `ORDER BY` tests the alias's own expression).
 */
export function nullsOrderSql(
  dialect: SqlDialect,
  expr: string,
  desc: boolean,
  nulls?: NullsPlacement,
  nullTest?: () => string,
): string {
  const key = `${expr} ${desc ? "DESC" : "ASC"}`;
  if (!nulls) return key;
  const nativeFirst = desc === (dialect.nullsSortLargest === true);
  if ((nulls === "first") === nativeFirst) return key;
  // `nullsSortLargest` dialects always rendered NULLS FIRST / LAST (first-row joins).
  if (dialect.nullsPlacementSyntax || dialect.nullsSortLargest) {
    return `${key} NULLS ${nulls === "first" ? "FIRST" : "LAST"}`;
  }
  const tested = nullTest ? nullTest() : expr;
  const nullKey = dialect.predicateValue
    ? dialect.predicateValue(`${tested} IS NULL`)
    : `(${tested} IS NULL)`;
  return `${nullKey} ${nulls === "first" ? "DESC" : "ASC"}, ${key}`;
}

/**
 * One `ORDER BY` key with the uniform "NULL is the smallest value" ordering
 * (`ASC` → NULL first, `DESC` → NULL last) unless `nulls` asks for another
 * placement — {@link nullsOrderSql}. Without `nulls`: `<expr> ASC` /
 * `<expr> DESC`, plus `NULLS FIRST` / `NULLS LAST` on a dialect where NULL
 * sorts largest ({@link SqlDialect.nullsSortLargest}). Shared by first-row
 * joins, `first` / `last` aggregates and the grouped `ORDER BY`.
 */
export function orderKeySql(
  dialect: SqlDialect,
  expr: string,
  desc: boolean,
  nulls?: NullsPlacement,
  nullTest?: () => string,
): string {
  return nullsOrderSql(dialect, expr, desc, nulls ?? (desc ? "last" : "first"), nullTest);
}

/**
 * Each JSON path segment wrapped in double quotes (`"a"`), for the dialects'
 * {@link SqlDialect.jsonExtract} path literals (`'$."a"."b"'`, `'{"a","b"}'`).
 *
 * A segment containing `"`, `\` or a control character has no quoting that
 * reads the same on every dialect (SQLite's quoted path labels have no escape
 * syntax), so it is rejected rather than escaped.
 *
 * An empty path (the JSON root — a primitive JSON column's value) has no segments.
 *
 * @throws for a segment that is empty or holds such a character.
 */
export function quotedJsonPathSegments(path: readonly string[]): string[] {
  return path.map((seg) => {
    let ok = seg.length > 0;
    for (let i = 0; ok && i < seg.length; i++) {
      const code = seg.charCodeAt(i);
      ok = code >= 0x20 && code !== 0x22 && code !== 0x5c;
    }
    if (!ok) {
      throw new Error(
        `JSON path segment ${JSON.stringify(seg)} can't be extracted — segments must be non-empty and free of '"', '\\' and control characters`,
      );
    }
    return `"${seg}"`;
  });
}

export const EMPTY_AND: TSqlFragment = { sql: "1=1", params: [] };
export const EMPTY_OR: TSqlFragment = { sql: "0=1", params: [] };

/** ORs predicate parts (parenthesized when several); no parts matches nothing. */
export function orFragment(parts: string[], params: unknown[]): TSqlFragment {
  if (parts.length === 0) return EMPTY_OR;
  return { sql: parts.length === 1 ? parts[0]! : `(${parts.join(" OR ")})`, params };
}

/**
 * The integer arms of a fulltext search: one predicate per range each
 * integer member matches for `term` (`searchTermIntegerRanges` — the exact
 * number, or the decimal prefix of a member with `prefix`), `<col> = ?` for a
 * one-value range and `<col> BETWEEN ? AND ?` otherwise — each served by the
 * member's index. `column` renders a member's column (`"ref_no"`,
 * `t."ref_no"`), `placeholder` each bound's (the filter visitor's
 * `placeholder` option). Empty when the term matches no member.
 */
export function integerSearchArms(
  members: readonly TDbIndexField[],
  term: string,
  column: (name: string) => string,
  placeholder: (field: string, value: unknown) => string = () => "?",
): TSqlFragment[] {
  const arms: TSqlFragment[] = [];
  for (const member of members) {
    const col = column(member.name);
    const bind = (value: number) => placeholder(member.name, value);
    for (const { min, max } of searchTermIntegerRanges(term, member.prefix)) {
      arms.push(
        min === max
          ? { sql: `${col} = ${bind(min)}`, params: [min] }
          : { sql: `${col} BETWEEN ${bind(min)} AND ${bind(max)}`, params: [min, max] },
      );
    }
  }
  return arms;
}

/**
 * The relevance ORDER BY of a fulltext search with no `$sort`:
 * rows an integer arm matched first (`CASE WHEN <arm> OR … THEN 0 ELSE 1 END`,
 * only next to a text rank), then `textRank` (its direction included, e.g.
 * `ts_rank(…) DESC`), then the primary-key columns ascending (quoted, after
 * `prefix`). Params: the CASE's, then the text rank's.
 */
export function searchRankOrder(
  dialect: Pick<SqlDialect, "quoteIdentifier">,
  opts: {
    /** The search's integer arms ({@link integerSearchArms}). */
    integerArms?: readonly TSqlFragment[];
    textRank?: TSqlFragment;
    pkColumns: readonly string[];
    /** Prepended to each quoted primary-key column (`t.`). */
    prefix?: string;
  },
): TSqlFragment {
  const parts: string[] = [];
  const params: unknown[] = [];
  const { integerArms: arms = [], textRank } = opts;
  if (textRank && arms.length > 0) {
    parts.push(`CASE WHEN ${arms.map((arm) => arm.sql).join(" OR ")} THEN 0 ELSE 1 END`);
    for (const arm of arms) params.push(...arm.params);
  }
  if (textRank) {
    parts.push(textRank.sql);
    params.push(...textRank.params);
  }
  for (const col of opts.pkColumns) {
    parts.push(`${opts.prefix ?? ""}${dialect.quoteIdentifier(col)} ASC`);
  }
  return { sql: parts.join(", "), params };
}
