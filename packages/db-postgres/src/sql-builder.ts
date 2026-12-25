import type { TDbCollation, TDbFieldMeta, TDbForeignKey, TFieldOps } from "@atscript/db";
import type { DbControls, TDbReadLock, TResolvedBucket } from "@atscript/db";
import type {
  AtscriptQueryFieldRef,
  TViewColumnMapping,
  TViewJsonType,
  TViewPlan,
} from "@atscript/db";
import { bucketTimeZoneUnavailable, DbError } from "@atscript/db";
import type {
  SqlDialect,
  TFilterVisitorOptions,
  TGeoCircle,
  TSqlFragment,
} from "@atscript/db-sql-tools";
import {
  buildInsert as _buildInsert,
  buildInsertMany as _buildInsertMany,
  buildSelect as _buildSelect,
  buildUpdate as _buildUpdate,
  buildDelete as _buildDelete,
  buildCreateView as _buildCreateView,
  buildViewSelect,
  buildAggregateSelect as _buildAggregateSelect,
  buildAggregateCount as _buildAggregateCount,
  sqlStringLiteral,
  sqlTimeZoneLiteral,
  refActionToSql,
  defaultValueForType as _defaultValueForType,
  emptyValueLiteral,
  isFillValue,
  defaultValueToSqlLiteral as _defaultValueToSqlLiteral,
  derivedColumnExpr,
  finalizeParams,
  parseRegexString,
  quotedJsonPathSegments,
  foreignKeySql,
  arithOverflowError,
  numericOutOfRangeError,
} from "@atscript/db-sql-tools";
import { BUCKET_MAX_INSTANT, BUCKET_MIN_INSTANT } from "@uniqu/core";

// Re-export shared utilities for consumers that import from this package
export { sqlStringLiteral, refActionToSql, finalizeParams, isFillValue };

/**
 * PostgreSQL-aware default value for a given design type.
 * PG uses native BOOLEAN (not TINYINT), so defaults must be `false`/`true` not `0`/`1`.
 */
export function defaultValueForType(designType: string): string {
  if (designType === "boolean") {
    return "false";
  }
  // PG uses JSONB — empty string is not valid JSON
  if (designType === "json" || designType === "object") {
    return "'{}'";
  }
  if (designType === "array") {
    return "'[]'";
  }
  return _defaultValueForType(designType);
}

/** {@link emptyValueLiteral} with the PostgreSQL literals. */
export function pgEmptyValue(field: TDbFieldMeta): string {
  return emptyValueLiteral(field, defaultValueForType);
}

/**
 * PostgreSQL-aware default value literal.
 * Converts boolean defaults to `true`/`false` instead of `1`/`0`.
 */
export function defaultValueToSqlLiteral(designType: string, value: string): string {
  if (designType === "boolean") {
    return value === "true" || value === "1" ? "true" : "false";
  }
  return _defaultValueToSqlLiteral(designType, value);
}

// ── PostgreSQL table options (passed to buildCreateTable) ─────────────────────

export interface TPgTableOptions {
  incrementFields?: ReadonlySet<string>;
  autoIncrementStart?: number;
  /** Optional type mapper override (e.g., for vector field support). Falls back to `pgTypeFromField`. */
  typeMapper?: (field: TDbFieldMeta) => string;
  /**
   * Target tables whose inline FOREIGN KEY constraints are omitted (added by
   * `syncForeignKeys` once every member of a foreign-key cycle exists).
   */
  deferForeignKeysTo?: ReadonlySet<string>;
}

// ── Identifier quoting ──────────────────────────────────────────────────────

/** Escapes a PostgreSQL identifier by doubling double-quotes. */
export function esc(name: string): string {
  return name.includes('"') ? name.replace(/"/g, '""') : name;
}

/** Double-quote-quotes a single identifier. */
export function qi(name: string): string {
  return `"${esc(name)}"`;
}

/**
 * Double-quote-quotes a table name, handling `schema.table` format.
 * Input is a raw name like `public.users` or just `users`.
 */
export function quoteTableName(name: string): string {
  const dot = name.indexOf(".");
  if (dot >= 0) {
    return `${qi(name.slice(0, dot))}.${qi(name.slice(dot + 1))}`;
  }
  return qi(name);
}

// ── PostgreSQL dialect ───────────────────────────────────────────────────────

/**
 * A `db.geoPoint` value written or filtered on before the adapter knows the
 * physical type of its column — a PostGIS `geography` / `geometry` column
 * (EWKT) or the JSONB fallback (`raw`, what the JSONB path binds). Whichever
 * adapter executes the statement resolves it right before it runs (the
 * marker may come from another table's formatter, e.g. a relational filter):
 * `native` answers for the column the marker was formatted for, probing the
 * catalog on `exec` when not known yet.
 */
export class PendingGeoPoint {
  constructor(
    readonly point: [number, number],
    readonly raw: unknown,
    readonly native: (exec: TGeoProbeExecutor) => boolean | Promise<boolean>,
  ) {}
}

/** The executor a {@link PendingGeoPoint} column probe runs on (the statement's own). */
export interface TGeoProbeExecutor {
  get<T>(sql: string, params?: unknown[]): Promise<T | null>;
}

/** Converts JS values to SQL-bindable params, keeping booleans native. */
function toPgValue(value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  if (value === null) {
    return null;
  }
  if (value instanceof PendingGeoPoint) {
    // Resolved before execution; the JSONB form gets the conversion now.
    return new PendingGeoPoint(value.point, toPgValue(value.raw), value.native);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return value;
}

/**
 * `INVALID_QUERY` for text a column's type cannot read (SQLSTATE 22P02), or an
 * id `prepareId` refuses for a native `uuid` key: "Invalid uuid".
 */
export function invalidTextError(type?: string): DbError {
  return new DbError("INVALID_QUERY", [
    { path: "", message: type ? `Invalid ${type}` : "Invalid input value" },
  ]);
}

/**
 * Text a JSON column can take as it is (`SqlDialect.jsonFromText`): an
 * object / array (by its first characters), or a whole JSON string, number,
 * `true`, `false` or `null` — so `42 Main St` is no number.
 */
const PG_JSON_LIKE = String.raw`^\s*(\{\s*["}]|\[\s*(["{[\]tfn0-9-])|("([^"\\]|\\.)*"|-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?|true|false|null)\s*$)`;

/** SQLSTATEs caused by a value of the request → what is wrong with it (the server's message follows). */
const PG_INVALID_VALUES: Record<string, string | undefined> = {
  "22001": "Value too long",
  "22021": "Invalid text",
  "2201B": "Invalid pattern ($regex)",
};

export const pgDialect: SqlDialect = {
  quoteIdentifier(name: string) {
    return qi(name);
  },
  quoteTable(name: string) {
    return quoteTableName(name);
  },
  // An untyped parameter takes the column's type: an integer past a smallint's
  // range may be past the column's, which raises 22003 instead of comparing
  relatedPlaceholder: (value) =>
    typeof value === "bigint" || (Number.isInteger(value) && Math.abs(value as number) > 32_767)
      ? "CAST(? AS BIGINT)"
      : "?",
  // (a SELECT without columns: DEFAULT VALUES inserts one row only)
  insertDefaults(rows: number) {
    return `SELECT FROM generate_series(1, ${rows})`;
  },
  unlimitedLimit: "ALL",
  stringLiteral: sqlStringLiteral,
  toValue: toPgValue,
  toParam(value: unknown) {
    if (value === undefined) {
      return null;
    }
    return value;
  },
  regex(quotedCol: string, value: unknown): TSqlFragment {
    const { pattern, flags } = parseRegexString(value);
    const op = flags.includes("i") ? "~*" : "~";
    return { sql: `${quotedCol} ${op} ?`, params: [pattern] };
  },
  integerText: (expr: string) => `CAST(CAST(${expr} AS BIGINT) AS TEXT)`,
  // PostGIS circle search on a geography(Point,4326) column. Only reachable
  // when the adapter reports isGeoSearchable() (PostGIS present) — the core
  // query guards throw GEO_NOT_SUPPORTED before translation otherwise.
  geoWithin(quotedCol: string, circle: TGeoCircle): TSqlFragment {
    return {
      sql: `ST_DWithin(${quotedCol}, ST_SetSRID(ST_MakePoint(?, ?), 4326)::geography, ?)`,
      params: [circle.center[0], circle.center[1], circle.radius],
    };
  },
  calendarBucket: pgCalendarBucket,
  jsonExtract: pgJsonExtract,
  // Schema sync's copy out of a JSON text column
  jsonExtractText: (quotedCol, path) => `((${quotedCol})::jsonb #>> ${pgJsonPath(path)})`,
  jsonExtractValue: (quotedCol, path) =>
    `NULLIF((${quotedCol})::jsonb #> ${pgJsonPath(path)}, 'null'::jsonb)`,
  // No JSON validity test before PostgreSQL 16: a whole JSON scalar, or text
  // that starts like an object / array, is kept (a malformed one fails the
  // later `::jsonb` cast and the sync); other text becomes a JSON string.
  jsonFromText: (quotedCol) =>
    `CASE WHEN ${quotedCol} ~ '${PG_JSON_LIKE}' THEN ${quotedCol} ELSE to_jsonb(${quotedCol})::text END`,
  castDouble: (expr: string) => `CAST(${expr} AS DOUBLE PRECISION)`,
  // `first` / `last` derived columns: a streaming MIN where the type has one
  anyValue: pgAnyValue,
  // No MIN / MAX over a boolean
  booleanAggregates: { min: "BOOL_AND", max: "BOOL_OR" },
  // Conditional aggregates: `SUM(x) FILTER (WHERE "c")`
  conditionalAggregate: "filter",
  // A row value with a NULL field is not NULL itself (COUNT would count it):
  // only rows whose every column is set form a combination.
  countDistinctColumns: (columns) =>
    `COUNT(DISTINCT CASE WHEN ${columns.map((c) => `${c} IS NOT NULL`).join(" AND ")} THEN (${columns.join(", ")}) END)`,
  /**
   * SQLSTATE 22003 (`numeric_value_out_of_range`), a double overflow in
   * aggregate arithmetic or a value outside its integer column's range, and
   * 22P02 (`invalid_text_representation`), text the column's
   * type cannot read — an email against a `uuid` column — are
   * `INVALID_QUERY`; so are 22001 (text longer than its column), 22021 (a
   * NUL character in text) and 2201B (a `$regex` pattern it cannot compile);
   * SQLSTATE 22023
   * (`invalid_parameter_value`, `time zone "…" not recognized`), raised by a
   * calendar bucket's `AT TIME ZONE '<tz>'`, is `BUCKET_TZ_UNAVAILABLE` — the
   * zone passed the core's IANA validation, so the server's tz database is
   * older than the runtime's.
   */
  mapQueryError(error: unknown, arithmetic: boolean) {
    const err = error as { code?: unknown; message?: unknown } | null;
    if (err?.code === "22003") return arithmetic ? arithOverflowError() : numericOutOfRangeError();
    if (err?.code === "22P02") {
      const type =
        typeof err.message === "string"
          ? /invalid input syntax for type ([\w ]+)/.exec(err.message)?.[1]
          : undefined;
      return invalidTextError(type);
    }
    const invalid = PG_INVALID_VALUES[err?.code as string];
    if (invalid) {
      return new DbError("INVALID_QUERY", [
        { path: "", message: `${invalid}: ${String(err!.message)}` },
      ]);
    }
    const zone =
      err?.code === "22023" && typeof err.message === "string"
        ? /time zone "([^"]*)" not recognized/.exec(err.message)?.[1]
        : undefined;
    return zone === undefined
      ? undefined
      : bucketTimeZoneUnavailable(
          `PostgreSQL does not recognize time zone "${zone}" — update the server's time zone data`,
        );
  },
  // PostgreSQL sorts NULL as the largest value — first-row joins render NULLS FIRST / LAST
  nullsSortLargest: true,
  nullsPlacementSyntax: true,
  createViewPrefix: "CREATE OR REPLACE VIEW",
  // `@db.schema` qualifies a view's sources
  schemaQualified: true,
  paramPlaceholder(index: number) {
    return `$${index}`;
  },
};

// ── JSON leaf extraction (views) ────────────────────────────────────────────

/** Cast applied to the `#>>` text per leaf type — `jsonb_typeof()` names equal the type names. */
const PG_JSON_LEAF_CAST: Readonly<Record<TViewJsonType, string>> = {
  string: "",
  number: "::double precision",
  boolean: "::boolean",
};

/** A `#>` / `#>>` path literal (`'{"a","b"}'`). */
function pgJsonPath(path: readonly string[]): string {
  // An empty path ('{}') addresses the JSON root (a primitive JSON column's value)
  return sqlStringLiteral(`{${quotedJsonPathSegments(path).join(",")}}`);
}

/**
 * Typed read of a JSON leaf (`SqlDialect.jsonExtract`): `jsonb_typeof()`
 * guards the declared type, so a missing path, JSON `null` or another JSON
 * type yields NULL (no coercion). Numbers are `double precision`, booleans
 * native. The column is cast `::jsonb`, so JSON and JSONB storage both work.
 */
function pgJsonExtract(quotedCol: string, path: readonly string[], type: TViewJsonType): string {
  const p = pgJsonPath(path);
  const j = `(${quotedCol})::jsonb`;
  const cast = PG_JSON_LEAF_CAST[type];
  const text = cast ? `(${j} #>> ${p})${cast}` : `${j} #>> ${p}`;
  return `CASE jsonb_typeof(${j} #> ${p}) WHEN '${type}' THEN ${text} END`;
}

// ── Calendar buckets ────────────────────────────────────────────────────────

/**
 * Calendar-bucket label over an epoch-ms column (BIGINT for
 * `@db.default.now`, DOUBLE PRECISION otherwise): TEXT `'YYYY-MM-DD'` — the
 * local date of the bucket's first day in `b.tz` — or, for `hour`,
 * `'YYYY-MM-DDTHH:00'` — the local wall-clock hour — or NULL for a NULL
 * source or one outside `[BUCKET_MIN_INSTANT, BUCKET_MAX_INSTANT)`.
 *
 * The wall time is `to_timestamp(col / 1000) AT TIME ZONE '<tz>'`:
 * `timestamptz AT TIME ZONE` yields the (zone-less) wall time in that zone,
 * independent of the session `TimeZone` — so a `+05:30` zone's hour starts at
 * :30 UTC and a DST fall-back's repeated hour is one label. The hour is
 * formatted from it; the other units truncate its `::date` with calendar
 * arithmetic — the week uses the generic `(isodow - weekStart + 7) % 7`
 * formula (`date_trunc('week')` is Monday-only). `date_trunc` and `to_char`
 * get an explicit `::timestamp`: a bare `date` resolves to their
 * `timestamptz` overloads, which would route through the session zone.
 *
 * Parameter-free (the zone is an inlined, charset-checked literal), so the
 * SELECT and GROUP BY renderings match structurally.
 */
export function pgCalendarBucket(quotedCol: string, b: TResolvedBucket): string {
  const wall = `(to_timestamp(${quotedCol}::double precision / 1000) AT TIME ZONE ${sqlTimeZoneLiteral(b.tz)})`;
  const local = `${wall}::date`;
  let value: string;
  let format = "YYYY-MM-DD";
  switch (b.unit) {
    case "hour": {
      value = wall;
      format = 'YYYY-MM-DD"T"HH24":00"';
      break;
    }
    case "day": {
      value = local;
      break;
    }
    case "week": {
      value = `(${local} - ((EXTRACT(ISODOW FROM ${local})::int - ${b.weekStartIso} + 7) % 7))`;
      break;
    }
    case "month":
    case "quarter":
    case "year": {
      value = `date_trunc('${b.unit}', ${local}::timestamp)`;
      break;
    }
    default: {
      throw new Error(`Unhandled calendar bucket unit "${String(b.unit satisfies never)}"`);
    }
  }
  const label = `to_char(${value}::timestamp, '${format}')`;
  return `CASE WHEN ${quotedCol} >= ${BUCKET_MIN_INSTANT} AND ${quotedCol} < ${BUCKET_MAX_INSTANT} THEN ${label} END`;
}

// ── Geo helpers (PostGIS) ────────────────────────────────────────────────────

/**
 * Distance-in-meters expression from a geography column to a query point.
 * Used as the `distExpr` of the shared geo search builder.
 */
export function pgGeoDistanceExpr(quotedCol: string, point: [number, number]): TSqlFragment {
  return {
    sql: `ST_Distance(${quotedCol}, ST_SetSRID(ST_MakePoint(?, ?), 4326)::geography)`,
    params: [point[0], point[1]],
  };
}

/** Formats a `[lng, lat]` tuple as EWKT — the text input format for geography params. */
export function geoPointToEwkt(point: [number, number]): string {
  return `SRID=4326;POINT(${point[0]} ${point[1]})`;
}

/**
 * Parses a hex-encoded (E)WKB point — the raw wire format the pg driver
 * returns for geography columns — back to a `[lng, lat]` tuple.
 * Returns `undefined` for anything that isn't a WKB point.
 */
export function parseEwkbPointHex(hex: string): [number, number] | undefined {
  if (hex.length < 42 || !/^[0-9A-Fa-f]+$/.test(hex)) {
    return undefined;
  }
  const buf = Buffer.from(hex, "hex");
  const littleEndian = buf.readUInt8(0) === 1;
  const type = littleEndian ? buf.readUInt32LE(1) : buf.readUInt32BE(1);
  if ((type & 0xff) !== 1) {
    // Not a point geometry
    return undefined;
  }
  const hasSrid = (type & 0x20_00_00_00) !== 0;
  const offset = hasSrid ? 9 : 5;
  if (buf.length < offset + 16) {
    return undefined;
  }
  const x = littleEndian ? buf.readDoubleLE(offset) : buf.readDoubleBE(offset);
  const y = littleEndian ? buf.readDoubleLE(offset + 8) : buf.readDoubleBE(offset + 8);
  return [x, y];
}

// ── Pre-bound DML builders ──────────────────────────────────────────────────

export function buildInsert(table: string, data: Record<string, unknown>): TSqlFragment {
  return _buildInsert(pgDialect, table, data);
}

/** Multi-row INSERT over `columns` (a missing column → `DEFAULT`). */
export function buildInsertMany(
  table: string,
  rows: readonly Record<string, unknown>[],
  columns: readonly string[],
): TSqlFragment {
  return _buildInsertMany(pgDialect, table, rows, columns);
}

export function buildSelect(
  table: string,
  where: TSqlFragment,
  controls?: DbControls,
  lock?: TDbReadLock,
  defaultOrder?: TSqlFragment,
  extraColumns?: string,
): TSqlFragment {
  return _buildSelect(pgDialect, table, where, controls, lock, defaultOrder, extraColumns);
}

export function buildUpdate(
  table: string,
  data: Record<string, unknown>,
  where: TSqlFragment,
  limit?: number,
  ops?: TFieldOps,
  versionColumn?: string,
  expectedVersion?: number,
): TSqlFragment {
  return _buildUpdate(pgDialect, table, data, where, limit, ops, versionColumn, expectedVersion);
}

export function buildDelete(table: string, where: TSqlFragment, limit?: number): TSqlFragment {
  return _buildDelete(pgDialect, table, where, limit);
}

/**
 * `CREATE OR REPLACE VIEW`, or — for `@db.view.materialized` —
 * `CREATE MATERIALIZED VIEW IF NOT EXISTS`, populated on creation. It has no
 * `OR REPLACE` form: schema sync drops a changed one first, and an existing
 * one keeps its rows until {@link buildRefreshView}.
 */
export function buildCreateView(
  viewName: string,
  plan: TViewPlan,
  columns: TViewColumnMapping[],
  resolveFieldRef: (ref: AtscriptQueryFieldRef) => string,
): string {
  if (!plan.materialized) {
    return _buildCreateView(pgDialect, viewName, plan, columns, resolveFieldRef);
  }
  return `CREATE MATERIALIZED VIEW IF NOT EXISTS ${quoteTableName(viewName)} AS ${buildViewSelect(pgDialect, plan, columns, resolveFieldRef)}`;
}

/** `DROP VIEW` or `DROP MATERIALIZED VIEW` (each kind drops only with its own), `IF EXISTS`, no CASCADE. */
export function buildDropView(viewName: string, materialized: boolean): string {
  return `DROP ${materialized ? "MATERIALIZED VIEW" : "VIEW"} IF EXISTS ${quoteTableName(viewName)}`;
}

/** `REFRESH MATERIALIZED VIEW` — re-runs a materialized view's query. */
export function buildRefreshView(viewName: string): string {
  return `REFRESH MATERIALIZED VIEW ${quoteTableName(viewName)}`;
}

export function buildAggregateSelect(
  table: string,
  where: TSqlFragment,
  controls: DbControls,
  filterOptions?: TFilterVisitorOptions,
): TSqlFragment {
  return _buildAggregateSelect(pgDialect, table, where, controls, filterOptions);
}

export function buildAggregateCount(
  table: string,
  where: TSqlFragment,
  controls: DbControls,
  filterOptions?: TFilterVisitorOptions,
): TSqlFragment {
  return _buildAggregateCount(pgDialect, table, where, controls, filterOptions);
}

// ── PostgreSQL-specific ──────────────────────────────────────────────────────

/**
 * The `COLLATE` clause of a column (native `@db.pg.collate`, else the
 * portable `@db.column.collate` mapping) — `""` when none applies.
 */
export function pgCollateClause(field: TDbFieldMeta): string {
  const nativeCollate = field.type?.metadata?.get("db.pg.collate") as string | undefined;
  if (nativeCollate) {
    return ` COLLATE "${nativeCollate}"`;
  }
  if (field.collate) {
    const pgCollate = collationToPg(field.collate);
    if (pgCollate) {
      return ` COLLATE ${pgCollate}`;
    }
  }
  return "";
}

/**
 * The definition of a `@db.column.derived` column:
 * `"col" type [COLLATE …] GENERATED ALWAYS AS (<json extraction>) STORED` —
 * always STORED (PostgreSQL's only generated kind before 18; adding one
 * rewrites the table), nullable, no DEFAULT. Shared by CREATE TABLE and
 * ADD COLUMN.
 */
export function pgDerivedColumnDef(field: TDbFieldMeta, sqlType: string): string {
  return `${qi(field.physicalName)} ${sqlType}${pgCollateClause(field)} GENERATED ALWAYS AS (${derivedColumnExpr(pgDialect, field)}) STORED`;
}

/**
 * Maps portable collation values to PostgreSQL collation names.
 *
 * Returns `null` for `'nocase'` — case-insensitive columns use CITEXT type instead
 * (provisioned via `CREATE EXTENSION IF NOT EXISTS citext` in `ensureTable`).
 * Users can also opt into ICU collation explicitly via `@db.pg.collate "und-u-ks-level2"`.
 */
export function collationToPg(collation: TDbCollation): string | null {
  switch (collation) {
    case "binary": {
      return '"C"';
    }
    case "nocase": {
      return null;
    }
    case "unicode": {
      return '"und-x-icu"';
    }
    default: {
      return '"und-x-icu"';
    }
  }
}

/** Maps integer primitive tags to PostgreSQL integer types.
 * Unsigned types are promoted to the next-larger PG type because
 * PostgreSQL only has signed integer types:
 *   uint16 (0-65535) → INTEGER (not SMALLINT which caps at 32767)
 *   uint32 (0-4.3B)  → BIGINT  (not INTEGER which caps at ~2.1B)
 */
function intTypeFromTags(tags: Set<string> | undefined): string {
  if (tags?.has("int8") || tags?.has("byte")) {
    return "SMALLINT";
  }
  if (tags?.has("uint8")) {
    return "SMALLINT";
  }
  if (tags?.has("int16")) {
    return "SMALLINT";
  }
  if (tags?.has("uint16") || tags?.has("port")) {
    return "INTEGER";
  }
  if (tags?.has("int32")) {
    return "INTEGER";
  }
  if (tags?.has("uint32")) {
    return "BIGINT";
  }
  if (tags?.has("int64") || tags?.has("uint64")) {
    return "BIGINT";
  }
  return "INTEGER";
}

/** Physical types `MIN` aggregates (base name, lower-cased): the streaming pick applies. */
const MIN_ORDERED_TYPE =
  /^(smallint|int2|integer|int|int4|bigint|int8|real|float4|double precision|float8|numeric|decimal|money|text|varchar|character varying|char|character|bpchar|date|time|timetz|timestamp|timestamptz|interval|time (with|without) time zone|timestamp (with|without) time zone)\b/;

/** Text key types: a value comes back in the form it was sent (modulo case for `citext`), so a returned key maps to its input row. */
const TEXT_KEY_TYPE = /^(text|varchar|character varying|char|character|bpchar|citext)\b/;

/** `true` when the physical column type `type` is a text type (see {@link TEXT_KEY_TYPE}). */
export function isTextKeyType(type: string): boolean {
  return TEXT_KEY_TYPE.test(type.trim().toLowerCase());
}

/**
 * The "any value of the group" pick of a `first` / `last` derived column
 * (constant within its group) over a PostgreSQL column: `MIN` (streaming — one
 * accumulator per group) for the ordered types and for every array column
 * (`MIN(anyarray)`; `ARRAY_AGG` over arrays builds a 2-D array and rejects NULL /
 * empty ones), `BOOL_AND` for a boolean, and `(ARRAY_AGG(x))[1]` only where the
 * physical type has no `MIN` (uuid, bytea, point, json / jsonb, citext,
 * `@db.pg.type` overrides, …) or is unknown.
 */
export function pgAnyValue(expr: string, field: TDbFieldMeta | undefined): string {
  const type = field ? pgTypeFromField(field).trim().toLowerCase() : "";
  if (type.endsWith("[]")) return `MIN(${expr})`;
  if (/^bool(ean)?\b/.test(type)) return `BOOL_AND(${expr})`;
  if (MIN_ORDERED_TYPE.test(type)) return `MIN(${expr})`;
  return `(ARRAY_AGG(${expr}))[1]`;
}

/**
 * Maps an Atscript field descriptor to a PostgreSQL column type.
 *
 * For FK fields, delegates to the target PK's type via `field.fkTargetField`
 * so the FK column type always matches the referenced column.
 */
export function pgTypeFromField(field: TDbFieldMeta): string {
  if (field.fkTargetField) {
    return pgTypeFromField(field.fkTargetField);
  }

  const tags = field.type?.type?.tags as Set<string> | undefined;
  const metadata = field.type?.metadata;

  // PostgreSQL-specific type override: @db.pg.type "CITEXT"
  const pgTypeOverride = metadata?.get("db.pg.type") as string | undefined;
  if (pgTypeOverride) {
    return pgTypeOverride;
  }

  const precision = metadata?.get("db.column.precision") as
    | { precision: number; scale: number }
    | undefined;

  switch (field.designType) {
    case "number": {
      if (precision) {
        return `NUMERIC(${precision.precision},${precision.scale})`;
      }
      if (field.defaultValue?.kind === "fn" && field.defaultValue.fn === "increment") {
        return "BIGINT";
      }
      // @db.default.now → BIGINT (store raw epoch ms, consistent with SQLite/MongoDB)
      // TIMESTAMPTZ would require type conversion at every driver.run() call site,
      // but SchemaSync and test factories bypass adapter-level formatters.
      if (field.defaultValue?.kind === "fn" && field.defaultValue.fn === "now") {
        return "BIGINT";
      }
      if (tags?.has("int")) {
        return intTypeFromTags(tags);
      }
      return "DOUBLE PRECISION";
    }
    case "integer": {
      return intTypeFromTags(tags);
    }
    case "decimal": {
      if (precision) {
        return `NUMERIC(${precision.precision},${precision.scale})`;
      }
      return "NUMERIC(10,2)";
    }
    case "long": {
      // a signed 64-bit integer; an identity with @db.default.increment
      return "BIGINT";
    }
    case "boolean": {
      return "BOOLEAN";
    }
    case "string": {
      // @db.column.collate 'nocase' → CITEXT (case-insensitive text type)
      // Handles equality, sorting, UNIQUE, LIKE, range, and aggregation correctly.
      // Only when no native @db.pg.collate override is set.
      if (field.collate === "nocase" && !metadata?.get("db.pg.collate")) {
        return "CITEXT";
      }
      if (tags?.has("char")) {
        return "CHAR(1)";
      }
      const maxLen = (metadata?.get("expect.maxLength") as { length: number } | undefined)?.length;
      if (maxLen !== undefined) {
        return `VARCHAR(${maxLen})`;
      }
      if (field.isPrimaryKey || field.defaultValue) {
        return "VARCHAR(255)";
      }
      return "TEXT";
    }
    case "json":
    case "object":
    case "array": {
      return "JSONB";
    }
    default: {
      if (field.isPrimaryKey || field.defaultValue) {
        return "VARCHAR(255)";
      }
      return "TEXT";
    }
  }
}

/**
 * Builds a CREATE TABLE IF NOT EXISTS statement with PostgreSQL syntax.
 */
export function buildCreateTable(
  table: string,
  fields: readonly TDbFieldMeta[],
  foreignKeys?: ReadonlyMap<string, TDbForeignKey>,
  options?: TPgTableOptions,
): string {
  const colDefs: string[] = [];
  const primaryKeys = fields.filter((f) => f.isPrimaryKey);

  for (const field of fields) {
    if (field.ignored) {
      continue;
    }

    const sqlType = options?.typeMapper?.(field) ?? pgTypeFromField(field);
    if (field.derived) {
      colDefs.push(pgDerivedColumnDef(field, sqlType));
      continue;
    }
    let def = `${qi(field.physicalName)} ${sqlType}`;

    // GENERATED BY DEFAULT AS IDENTITY for @db.default.increment
    if (options?.incrementFields?.has(field.path)) {
      const start = options.autoIncrementStart;
      def +=
        start !== undefined
          ? ` GENERATED BY DEFAULT AS IDENTITY (START WITH ${start})`
          : " GENERATED BY DEFAULT AS IDENTITY";
    }

    if (!field.optional && !field.isPrimaryKey && !options?.incrementFields?.has(field.path)) {
      def += " NOT NULL";
    }
    if (field.defaultValue?.kind === "value") {
      def += ` DEFAULT ${defaultValueToSqlLiteral(field.designType, field.defaultValue.value)}`;
    } else if (field.defaultValue?.kind === "fn") {
      if (field.defaultValue.fn === "uuid") {
        def += " DEFAULT gen_random_uuid()";
      } else if (field.defaultValue.fn === "now") {
        // Epoch ms as BIGINT — matches the BIGINT column type for @db.default.now
        def += " DEFAULT (extract(epoch from now()) * 1000)::bigint";
      }
      // increment is handled via GENERATED AS IDENTITY above
    }

    // Collation (portable or native override)
    def += pgCollateClause(field);

    colDefs.push(def);
  }

  // Primary key constraint
  if (primaryKeys.length === 1) {
    const pkCol = qi(primaryKeys[0].physicalName);
    for (let i = 0; i < colDefs.length; i++) {
      if (colDefs[i].startsWith(`${pkCol} `)) {
        colDefs[i] += " PRIMARY KEY";
        break;
      }
    }
  } else if (primaryKeys.length > 1) {
    const pkCols = primaryKeys.map((pk) => qi(pk.physicalName)).join(", ");
    colDefs.push(`PRIMARY KEY (${pkCols})`);
  }

  // Foreign key constraints — members of a foreign-key cycle are created
  // without the inline constraints to each other (schema sync adds them
  // afterwards via syncForeignKeys once every member exists).
  if (foreignKeys) {
    for (const fk of foreignKeys.values()) {
      if (options?.deferForeignKeysTo?.has(fk.targetTable)) {
        continue;
      }
      colDefs.push(foreignKeySql(qi, fk));
    }
  }

  return `CREATE TABLE IF NOT EXISTS ${quoteTableName(table)} (${colDefs.join(", ")})`;
}

/**
 * Offsets numbered placeholders ($1, $2, ...) in a SQL fragment by a given amount.
 * Used when a fragment's params follow earlier ones (a `$snippet` headline after its page).
 */
export function offsetPlaceholders(fragment: TSqlFragment, offset: number): TSqlFragment {
  if (offset === 0) {
    return fragment;
  }
  const sql = fragment.sql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + offset}`);
  return { sql, params: fragment.params };
}
