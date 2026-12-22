import type { TDbFieldMeta, TDbForeignKey, TFieldOps } from "@atscript/db";
import type { DbControls } from "@atscript/db";
import type {
  AtscriptQueryFieldRef,
  TViewColumnMapping,
  TViewJsonType,
  TViewPlan,
} from "@atscript/db";
import { DbError, fkColumns } from "@atscript/db";
import type { SqlDialect, TGeoCircle, TSqlFragment, TSqlFromSource } from "@atscript/db-sql-tools";

import { sqliteCalendarBucket } from "./calendar-bucket";
import {
  buildInsert as _buildInsert,
  buildSelect as _buildSelect,
  buildUpdate as _buildUpdate,
  buildDelete as _buildDelete,
  buildCreateView as _buildCreateView,
  buildAggregateSelect as _buildAggregateSelect,
  buildAggregateCount as _buildAggregateCount,
  toSqlValue,
  sqlStringLiteral,
  refActionToSql,
  defaultValueForType,
  defaultValueToSqlLiteral,
  derivedColumnExpr,
  parseRegexString,
  jsonDollarPath,
  arithOverflowError,
} from "@atscript/db-sql-tools";

// Re-export shared utilities for consumers that import from this package
export { sqlStringLiteral, defaultValueForType, defaultValueToSqlLiteral };

/**
 * The generated-column clause of a `@db.column.derived` field:
 * `GENERATED ALWAYS AS (<json extraction>) VIRTUAL` — computed per read,
 * never stored, nullable (a missing or off-type leaf is NULL), no DEFAULT;
 * `COLLATE` may follow it. Shared by CREATE TABLE and ADD COLUMN.
 */
export function sqliteDerivedClause(field: TDbFieldMeta): string {
  return ` GENERATED ALWAYS AS (${derivedColumnExpr(sqliteDialect, field)}) VIRTUAL${sqliteCollateClause(field)}`;
}

/** The `COLLATE` clause of a `@db.column.collate` field (SQLite's built-in names) — `""` without one. */
export function sqliteCollateClause(field: TDbFieldMeta): string {
  return field.collate ? ` COLLATE ${field.collate.toUpperCase()}` : "";
}
export { toSqlValue as toSqliteValue };

// ── SQLite identifier quoting ────────────────────────────────────────────────

export function esc(name: string): string {
  return name.includes('"') ? name.replace(/"/g, '""') : name;
}

// ── SQLite dialect ───────────────────────────────────────────────────────────

/**
 * Regex characters whose backslash form means "literal char". The walker emits
 * the unescaped char (with re-escaping for SQL LIKE wildcards). Anything outside
 * this set — `\d`, `\w`, `\s`, `\b`, etc. — is rejected as an unsupported feature.
 */
const REGEX_LITERAL_ESCAPES = new Set(".^$()[]{}|/+*?-\\");

/**
 * Unescaped regex metacharacters with no LIKE equivalent. Subset of
 * {@link REGEX_LITERAL_ESCAPES}: the same chars are rejected unescaped here
 * but accepted as literals when preceded by `\`.
 */
const REGEX_UNSUPPORTED = new Set("()[]{}|*+?");

/**
 * Escapes literal text for SQL LIKE under `ESCAPE '\'`. `%`, `_`, and `\`
 * are LIKE metachars and need a backslash prefix; everything else passes through.
 */
export function likeEscape(text: string): string {
  return text.replace(/[%_\\]/g, "\\$&");
}

/** The `INVALID_QUERY` of a pattern SQLite cannot match. */
function patternError(message: string): DbError {
  return new DbError("INVALID_QUERY", [{ path: "", message }]);
}

/**
 * Translates a regex pattern into a SQLite LIKE pattern. The dialect emits the
 * resulting SQL with `ESCAPE '\'`, so `\%` and `\_` in the output denote literal
 * `%` / `_`, and `\\` denotes a literal backslash.
 *
 * Supported subset:
 * - anchors `^` and `$` (must appear at the very start / end of the pattern)
 * - `.` (any single char) and `.*` (any run of chars)
 * - escaped literals: `\.`, `\^`, `\$`, `\(`, `\)`, `\[`, `\]`, `\{`, `\}`,
 *   `\|`, `\/`, `\+`, `\*`, `\?`, `\-`, `\\`
 *
 * Throws `INVALID_QUERY` on character classes, alternation, groups, quantifiers other than `.*`,
 * and shorthand classes (`\d`, `\w`, `\s`, `\b`, …) — these would silently match
 * the wrong rows under a naive translation, and a Node-side fallback would break
 * pagination, ordering, and aggregation pushdown.
 *
 * `^` and `$` outside the start/end of the pattern are treated as literal chars
 * (multiline anchors aren't supported).
 */
function regexToLike(pattern: string): string {
  const hasStart = pattern.startsWith("^");
  const hasEnd = endsWithUnescapedDollar(pattern);
  const start = hasStart ? 1 : 0;
  const end = hasEnd ? pattern.length - 1 : pattern.length;

  let out = "";
  for (let i = start; i < end; i++) {
    const c = pattern[i]!;

    if (c === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) {
        throw patternError(`Trailing backslash in regex pattern: ${pattern}`);
      }
      if (!REGEX_LITERAL_ESCAPES.has(next)) {
        throw patternError(
          `Unsupported regex escape '\\${next}' in pattern '${pattern}' — only literal-meaning escapes are supported by the SQLite LIKE translation`,
        );
      }
      out += likeEscape(next);
      i++;
      continue;
    }

    if (c === ".") {
      if (pattern[i + 1] === "*") {
        out += "%";
        i++;
      } else {
        out += "_";
      }
      continue;
    }

    if (REGEX_UNSUPPORTED.has(c)) {
      throw patternError(
        `Unsupported regex feature '${c}' in pattern '${pattern}' — only anchors, '.', '.*', and escaped literals are supported by the SQLite LIKE translation`,
      );
    }

    out += likeEscape(c);
  }

  if (hasStart && hasEnd) return out;
  if (hasStart) return `${out}%`;
  if (hasEnd) return `%${out}`;
  return `%${out}%`;
}

/**
 * `$` at the end of the pattern is the end-anchor only if it is not preceded by
 * an odd number of backslashes (i.e. not escaped). `\$` and `\\\$` are literal,
 * `$` and `\\$` are anchors.
 */
function endsWithUnescapedDollar(s: string): boolean {
  const m = s.match(/(\\*)\$$/);
  return m !== null && m[1]!.length % 2 === 0;
}

export const sqliteDialect: SqlDialect = {
  quoteIdentifier(name: string) {
    return `"${esc(name)}"`;
  },
  quoteTable(name: string) {
    return `"${esc(name)}"`;
  },
  // (DEFAULT VALUES takes no ON CONFLICT; a NULL rowid is generated)
  insertDefaults() {
    return "(rowid) VALUES (NULL)";
  },
  unlimitedLimit: "-1",
  stringLiteral: sqlStringLiteral,
  toValue: toSqlValue,
  toParam(value: unknown) {
    if (value === undefined) {
      return null;
    }
    return typeof value === "boolean" ? (value ? 1 : 0) : value;
  },
  regex(quotedCol: string, value: unknown): TSqlFragment {
    const { pattern, flags } = parseRegexString(value);
    const likePattern = regexToLike(pattern);
    const collate = flags.includes("i") ? " COLLATE NOCASE" : "";
    return { sql: `${quotedCol} LIKE ? ESCAPE '\\'${collate}`, params: [likePattern] };
  },
  // Integers live in REAL columns, so the inner cast is required: a stored
  // 29461277 would otherwise print as "29461277.0".
  integerText: (expr: string) => `CAST(CAST(${expr} AS INTEGER) AS TEXT)`,
  // Haversine circle search over the JSON-stored `[lng, lat]` tuple.
  // Requires SQLite built with math functions (default in better-sqlite3).
  geoWithin(quotedCol: string, circle: TGeoCircle): TSqlFragment {
    const dist = haversineDistanceExpr(quotedCol, circle.center);
    return { sql: `${dist.sql} <= ?`, params: [...dist.params, circle.radius] };
  },
  // `atscript_bucket(col, unit, tz, weekStart)` — the UDF the adapter registers
  // on its driver (the `@uniqu/core` kernel). The adapter advertises no bucket
  // units when its driver cannot register it, so the core rejects bucket
  // queries before this renders.
  calendarBucket: sqliteCalendarBucket,
  jsonExtract: sqliteJsonExtract,
  // Schema sync's copy out of a JSON text column: `json_extract`
  // gives scalars as SQL values and objects / arrays as JSON text; `->` gives
  // JSON text (`'null'` for JSON null).
  jsonExtractText: (quotedCol, path) => `json_extract(${quotedCol}, ${jsonDollarPath(path)})`,
  jsonExtractValue: (quotedCol, path) => `NULLIF(${quotedCol} -> ${jsonDollarPath(path)}, 'null')`,
  jsonFromText: (quotedCol) =>
    `CASE WHEN json_valid(${quotedCol}) THEN ${quotedCol} ELSE json_quote(${quotedCol}) END`,
  castDouble: (expr: string) => `CAST(${expr} AS REAL)`,
  // A `first` / `last` of a decimal keeps its column's `REAL` affinity, so a
  // text comparand (`$having: { last: "5.01" }`, the stored value's text)
  // compares by value, as on the column itself.
  anyValue: (expr, field) =>
    field?.designType === "decimal" ? `CAST(MIN(${expr}) AS REAL)` : `MIN(${expr})`,
  // `NULLS FIRST` / `NULLS LAST` — SQLite ≥ 3.30 (better-sqlite3 bundles a newer one).
  nullsPlacementSyntax: true,
  // Conditional aggregates: `SUM(x) FILTER (WHERE "c")` — SQLite ≥ 3.30
  conditionalAggregate: "filter",
  // One distinct value per combination (no string concatenation, so no
  // separator can collide); `json_array` of a NULL is not NULL, so a row with
  // any NULL column is left out explicitly.
  countDistinctColumns: (columns) =>
    `COUNT(DISTINCT CASE WHEN ${columns.map((c) => `${c} IS NOT NULL`).join(" AND ")} THEN json_array(${columns.join(", ")}) END)`,
  createViewPrefix: "CREATE VIEW IF NOT EXISTS",
  // `SUM()` of INTEGERs beyond 64 bits throws `integer overflow` (a `long` column) — the
  // "Arithmetic overflow" 400 PostgreSQL and MySQL answer an overflow with
  mapQueryError(error: unknown) {
    return isIntegerOverflow(error) ? arithOverflowError() : undefined;
  },
};

/** Whether `error` is SQLite's `integer overflow` (a `SUM()` of INTEGERs beyond 64 bits). */
function isIntegerOverflow(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === "SQLITE_ERROR" &&
    error.message === "integer overflow"
  );
}

// ── JSON leaf extraction (views) ────────────────────────────────────────────

/**
 * Typed read of a JSON leaf (`SqlDialect.jsonExtract`): `json_type()` guards
 * the declared type, so a missing path, JSON `null` or another JSON type
 * yields NULL (no coercion). Booleans come back as 1/0 — the view's boolean
 * formatter converts them.
 */
function sqliteJsonExtract(
  quotedCol: string,
  path: readonly string[],
  type: TViewJsonType,
): string {
  const p = jsonDollarPath(path);
  const t = `json_type(${quotedCol}, ${p})`;
  const v = `json_extract(${quotedCol}, ${p})`;
  switch (type) {
    case "string": {
      return `CASE ${t} WHEN 'text' THEN ${v} END`;
    }
    case "number": {
      return `CASE ${t} WHEN 'integer' THEN ${v} WHEN 'real' THEN ${v} END`;
    }
    case "boolean": {
      return `CASE ${t} WHEN 'true' THEN 1 WHEN 'false' THEN 0 END`;
    }
    default: {
      return type satisfies never;
    }
  }
}

// ── Geo helpers (haversine over JSON-stored tuples) ─────────────────────────

/**
 * Great-circle distance in meters from a JSON-stored `[lng, lat]` column to a
 * query point, via the haversine formula (mean earth radius 6 371 000 m).
 * NULL columns yield NULL — geo search excludes them, matching `$geoNear`.
 * Needs SQLite math functions (`SQLITE_ENABLE_MATH_FUNCTIONS`, on by default
 * in better-sqlite3 builds).
 */
export function haversineDistanceExpr(quotedCol: string, point: [number, number]): TSqlFragment {
  const lat = `radians(json_extract(${quotedCol}, '$[1]'))`;
  const lng = `radians(json_extract(${quotedCol}, '$[0]'))`;
  // 2 * R * asin(sqrt(a)); min() guards asin's domain against float rounding
  const sql =
    `12742000.0 * asin(min(1.0, sqrt(` +
    `pow(sin((${lat} - radians(?)) / 2.0), 2) + ` +
    `cos(radians(?)) * cos(${lat}) * pow(sin((${lng} - radians(?)) / 2.0), 2)` +
    `)))`;
  return { sql, params: [point[1], point[1], point[0]] };
}

// ── Pre-bound DML builders ──────────────────────────────────────────────────

/**
 * Builds an INSERT statement.
 *
 * @param table - Table name.
 * @param data - Column→value map.
 * @returns `{ sql, params }` ready for `driver.run()`.
 */
export function buildInsert(table: string, data: Record<string, unknown>): TSqlFragment {
  return _buildInsert(sqliteDialect, table, data);
}

/**
 * Builds a SELECT statement with optional sort, limit, offset, projection
 * (`extraColumns`: verbatim SELECT-list items after it).
 */
export function buildSelect(
  table: TSqlFromSource,
  where: TSqlFragment,
  controls?: DbControls,
  defaultOrder?: TSqlFragment,
  extraColumns?: string,
): TSqlFragment {
  return _buildSelect(sqliteDialect, table, where, controls, undefined, defaultOrder, extraColumns);
}

/**
 * Builds an UPDATE ... SET ... WHERE statement.
 */
export function buildUpdate(
  table: string,
  data: Record<string, unknown>,
  where: TSqlFragment,
  ops?: TFieldOps,
  versionColumn?: string,
  expectedVersion?: number,
): TSqlFragment {
  return _buildUpdate(
    sqliteDialect,
    table,
    data,
    where,
    undefined,
    ops,
    versionColumn,
    expectedVersion,
  );
}

/**
 * Builds a DELETE ... WHERE statement.
 */
export function buildDelete(table: string, where: TSqlFragment): TSqlFragment {
  return _buildDelete(sqliteDialect, table, where);
}

/**
 * Builds a CREATE VIEW IF NOT EXISTS statement from a view plan and column mappings.
 *
 * @param viewName - The view name.
 * @param plan - Resolved view plan (entry table, joins, filter).
 * @param columns - Column mappings (view column → source table.column).
 * @param resolveFieldRef - Resolves a query field ref to `"table"."column"` SQL.
 */
export function buildCreateView(
  viewName: string,
  plan: TViewPlan,
  columns: TViewColumnMapping[],
  resolveFieldRef: (ref: AtscriptQueryFieldRef) => string,
): string {
  return _buildCreateView(sqliteDialect, viewName, plan, columns, resolveFieldRef);
}

/**
 * Builds a SELECT ... GROUP BY statement with aggregate functions.
 */
export function buildAggregateSelect(
  table: TSqlFromSource,
  where: TSqlFragment,
  controls: DbControls,
): TSqlFragment {
  return _buildAggregateSelect(sqliteDialect, table, where, controls);
}

/**
 * Builds a COUNT query for the number of distinct groups.
 */
export function buildAggregateCount(
  table: TSqlFromSource,
  where: TSqlFragment,
  controls: DbControls,
): TSqlFragment {
  return _buildAggregateCount(sqliteDialect, table, where, controls);
}

// ── SQLite-specific DDL ──────────────────────────────────────────────────────

/**
 * Maps an Atscript `@db.search.vector` similarity value to a sqlite-vec `vec0` metric.
 * `dotProduct` falls back to `cosine` because vec0 has no dedicated dot-product metric.
 */
export function similarityToVecMetric(s: string | undefined): "cosine" | "l2" | "l1" {
  if (s === "euclidean") {
    return "l2";
  }
  return "cosine";
}

/**
 * Maps Atscript design types to SQLite storage types.
 */
export function sqliteTypeFromDesignType(designType: string): string {
  switch (designType) {
    case "number":
    case "integer":
    case "decimal": {
      return "REAL";
    }
    case "boolean":
    case "long": {
      // a `long` is a 64-bit INTEGER — exact, read with bigints
      return "INTEGER";
    }
    case "string": {
      return "TEXT";
    }
    default: {
      // Arrays, objects, etc. → store as JSON text
      return "TEXT";
    }
  }
}

/**
 * Whether a primary key of `designType` is an INTEGER (the rowid alias, and
 * `AUTOINCREMENT` with `@db.default.increment`): a `number` or a `long`.
 */
export function isIntegerKeyType(designType: string): boolean {
  return designType === "number" || designType === "integer" || designType === "long";
}

/**
 * The `AUTOINCREMENT` column of a table: its `@db.default.increment` field
 * when that is the whole, integer primary key. Only such a table has a row in
 * `sqlite_sequence`, and that table exists only once one was created.
 */
export function autoIncrementKey(fields: readonly TDbFieldMeta[]): TDbFieldMeta | undefined {
  const keys = fields.filter((f) => f.isPrimaryKey);
  const [key] = keys;
  return keys.length === 1 &&
    key!.defaultValue?.kind === "fn" &&
    key!.defaultValue.fn === "increment" &&
    isIntegerKeyType(key!.designType)
    ? key
    : undefined;
}

/**
 * Builds a CREATE TABLE IF NOT EXISTS statement from field descriptors.
 * Uses pre-computed {@link TDbFieldMeta} — no raw type introspection needed.
 */
export function buildCreateTable(
  table: string,
  fields: readonly TDbFieldMeta[],
  foreignKeys?: ReadonlyMap<string, TDbForeignKey>,
  options?: { typeMapper?: (field: TDbFieldMeta) => string },
): string {
  const colDefs: string[] = [];
  const primaryKeys = fields.filter((f) => f.isPrimaryKey);
  const autoIncrement = autoIncrementKey(fields);

  for (const field of fields) {
    if (field.ignored) {
      continue;
    }

    // Numeric primary keys must be INTEGER (not REAL) for SQLite rowid alias / auto-increment
    const sqlType =
      options?.typeMapper?.(field) ??
      (field.isPrimaryKey && isIntegerKeyType(field.designType)
        ? "INTEGER"
        : sqliteTypeFromDesignType(field.designType));

    let def = `"${esc(field.physicalName)}" ${sqlType}`;
    if (field.derived) {
      colDefs.push(def + sqliteDerivedClause(field));
      continue;
    }
    if (field.isPrimaryKey && primaryKeys.length === 1) {
      def += " PRIMARY KEY";
      // (enables sqlite_sequence seeding for start values)
      if (field === autoIncrement) def += " AUTOINCREMENT";
    }
    if (!field.optional && !field.isPrimaryKey) {
      def += " NOT NULL";
    }
    if (field.defaultValue?.kind === "value") {
      def += ` DEFAULT ${defaultValueToSqlLiteral(field.designType, field.defaultValue.value)}`;
    }
    def += sqliteCollateClause(field);
    colDefs.push(def);
  }

  // Composite primary key
  if (primaryKeys.length > 1) {
    const pkCols = primaryKeys.map((pk) => `"${esc(pk.physicalName)}"`).join(", ");
    colDefs.push(`PRIMARY KEY (${pkCols})`);
  }

  // Foreign key constraints
  if (foreignKeys) {
    for (const fk of foreignKeys.values()) {
      const { fields, targetFields } = fkColumns(fk);
      const localCols = fields.map((f) => `"${esc(f)}"`).join(", ");
      const targetCols = targetFields.map((f) => `"${esc(f)}"`).join(", ");
      let constraint = `FOREIGN KEY (${localCols}) REFERENCES "${esc(fk.targetTable)}" (${targetCols})`;
      if (fk.onDelete) {
        constraint += ` ON DELETE ${refActionToSql(fk.onDelete)}`;
      }
      if (fk.onUpdate) {
        constraint += ` ON UPDATE ${refActionToSql(fk.onUpdate)}`;
      }
      colDefs.push(constraint);
    }
  }

  return `CREATE TABLE IF NOT EXISTS "${esc(table)}" (${colDefs.join(", ")})`;
}
