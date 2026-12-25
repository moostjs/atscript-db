import type {
  TDbCollation,
  TDbFieldMeta,
  TDbForeignKey,
  TDbWriteLimit,
  TFieldOps,
} from "@atscript/db";
import type { DbControls, TDbReadLock, TResolvedBucket } from "@atscript/db";
import type {
  AtscriptQueryFieldRef,
  TViewColumnMapping,
  TViewJsonType,
  TViewPlan,
} from "@atscript/db";
import type {
  SqlDialect,
  TGeoCircle,
  TSqlFragment,
  TSqlFromSource,
  TSqlWriteLimit,
} from "@atscript/db-sql-tools";
import {
  buildInsert as _buildInsert,
  buildInsertMany as _buildInsertMany,
  buildSelect as _buildSelect,
  buildUpdate as _buildUpdate,
  buildDelete as _buildDelete,
  buildCreateView as _buildCreateView,
  buildAggregateSelect as _buildAggregateSelect,
  buildAggregateCount as _buildAggregateCount,
  toSqlValue,
  sqlTimeZoneLiteral,
  refActionToSql,
  defaultValueForType,
  emptyValueLiteral,
  defaultValueToSqlLiteral,
  derivedColumnExpr,
  parseRegexString,
  jsonDollarPath,
  foreignKeySql,
  arithOverflowError,
  numericOutOfRangeError,
  orderByList,
  writeLimitCount,
} from "@atscript/db-sql-tools";
import { DbError, exactKey } from "@atscript/db";
import { BUCKET_MAX_INSTANT, BUCKET_MIN_INSTANT } from "@uniqu/core";

import { mysqlName, mysqlOnUpdateExpr } from "./annotation-values";

// Re-export shared utilities for consumers that import from this package
export { refActionToSql, defaultValueForType, emptyValueLiteral };

/** A plain number: what {@link MysqlExactNumber} may put into SQL text. */
const EXACT_NUMBER_RE = /^-?\d+(?:\.\d+)?$/;

/** The most digits of a MySQL exact value (DECIMAL(65)) — a longer literal is a DOUBLE. */
const MAX_EXACT_DIGITS = 65;

/**
 * A `decimal` bound as an exact numeric literal: mysql2
 * inlines `toSqlString()` unquoted, so MySQL takes it as a DECIMAL — a
 * quoted string compared with a DECIMAL column or aggregate is compared as a
 * DOUBLE, which matches a 20-digit value's neighbours. Its text is a plain
 * number by construction (re-checked here, never trusted from the caller), so
 * nothing else can reach the SQL text. `toString()` is the same text (key
 * tuples of insert-ignore).
 */
export class MysqlExactNumber {
  private constructor(private readonly text: string) {}

  /**
   * `value` — a decimal's text as the core hands it (a write, a filter
   * comparand: lenient forms like `" 5 "` or `"1e3"` included) — as an exact
   * literal of its value ({@link exactKey}), or `undefined` when it is no
   * number (an operator payload such as `$exists: true`) or has more digits
   * than a MySQL DECIMAL holds.
   */
  static of(value: unknown): MysqlExactNumber | undefined {
    if (typeof value !== "string") return undefined;
    const key = exactKey(value);
    if (key === undefined || !EXACT_NUMBER_RE.test(key)) return undefined;
    return key.replace(/[-.]/g, "").length <= MAX_EXACT_DIGITS
      ? new MysqlExactNumber(key)
      : undefined;
  }

  toSqlString(): string {
    return this.text;
  }

  toString(): string {
    return this.text;
  }
}

/**
 * The toStorage of a MySQL `decimal` column: its text as a
 * {@link MysqlExactNumber}; anything else as it is.
 */
export function mysqlDecimalParam(value: unknown): unknown {
  return MysqlExactNumber.of(value) ?? value;
}

/**
 * A MySQL string literal: quotes doubled and backslashes escaped — MySQL
 * reads `\` as an escape in a string literal (unless the server runs with
 * `NO_BACKSLASH_ESCAPES`), so the shared `sqlStringLiteral` would drop or
 * reinterpret them (`'a\b'` stores a backspace, `'x\'` is unterminated).
 */
export function mysqlStringLiteral(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

// ── MySQL table options (passed to buildCreateTable) ─────────────────────────

export interface TMysqlTableOptions {
  engine?: string;
  charset?: string;
  collation?: string;
  autoIncrementStart?: number;
  incrementFields?: ReadonlySet<string>;
  onUpdateFields?: ReadonlyMap<string, string>;
  /** Field path → column character set (`@db.mysql.charset` on the field). */
  charsetFields?: ReadonlyMap<string, string>;
  /** See {@link TMysqlColumnContext.keyTableCharsets}. */
  keyTableCharsets?: ReadonlyMap<string, TMysqlCharset>;
  /** Adapter type mapper (vector/encrypted folding). Falls back to `mysqlTypeFromField`. */
  typeMapper?: (field: TDbFieldMeta) => string;
  /**
   * Target tables whose inline FOREIGN KEY constraints are omitted (added by
   * `syncForeignKeys` once every member of a foreign-key cycle exists).
   */
  deferForeignKeysTo?: ReadonlySet<string>;
}

// ── Column definitions ──────────────────────────────────────

/** A character set and, when it is not the set's default, its collation. */
export interface TMysqlCharset {
  charset: string;
  collation?: string;
}

export interface TMysqlColumnContext {
  /** Physical names of `@db.default.increment` columns (→ AUTO_INCREMENT). */
  incrementFields?: ReadonlySet<string>;
  /** Field path → ON UPDATE expression (`@db.mysql.onUpdate`). */
  onUpdateFields?: ReadonlyMap<string, string>;
  /** Field path → column character set (`@db.mysql.charset` on the field). */
  charsetFields?: ReadonlyMap<string, string>;
  /**
   * Foreign-key column path → the referenced TABLE's character set and
   * collation, where they differ from this table's (see {@link mysqlColumnCharset}).
   */
  keyTableCharsets?: ReadonlyMap<string, TMysqlCharset>;
  /** Adapter type mapper. Falls back to `mysqlTypeFromField`. */
  typeMapper?: (field: TDbFieldMeta) => string;
  /**
   * - `create`: column of a CREATE TABLE (PRIMARY KEY implies NOT NULL);
   * - `add`: ALTER TABLE … ADD COLUMN — never `AUTO_INCREMENT` (MySQL requires
   *   a key in the same statement; the primary-key rebuild re-declares the
   *   column with it); a required column without a model default gets an
   *   invented type default so existing rows can be filled
   *   (`inventedDefault: true`; the caller drops it right after);
   * - `modify`: ALTER TABLE … MODIFY COLUMN — the full definition, so
   *   DEFAULT / COLLATE / ON UPDATE / AUTO_INCREMENT are never lost.
   */
  purpose: "create" | "add" | "modify";
}

export interface TMysqlColumnDefinition {
  /** `` `name` TYPE [AUTO_INCREMENT] NULL|NOT NULL [DEFAULT …] [COLLATE …] [ON UPDATE …] `` */
  def: string;
  /** A type default was invented for a required, default-less column (`purpose: "add"`). */
  inventedDefault: boolean;
}

/** TEXT / BLOB families (`TINYTEXT` … `LONGBLOB`). */
const TEXT_BLOB_RE = /^(TINY|MEDIUM|LONG)?(TEXT|BLOB)\b/i;

/** Spatial types (`POINT SRID 4326`, `GEOMETRY`, `MULTI*`, …). */
export const GEOMETRY_RE =
  /^(GEOMETRY|POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON|GEOMETRYCOLLECTION)\b/i;

/**
 * A column type as DDL. `SRID n` is MySQL's, MariaDB writes `REF_SYSTEM_ID=n`:
 * MySQL runs what is in `/*!80003 … *\/`, MariaDB what is in `/*M! … *\/`.
 */
export function mysqlTypeSql(sqlType: string): string {
  return sqlType.replace(/\bSRID (\d+)/i, "/*!80003 SRID $1 */ /*M! REF_SYSTEM_ID=$1 */");
}

/** TEXT/BLOB/JSON/GEOMETRY families only accept the expression form `DEFAULT (expr)` (MySQL ≥ 8.0.13). */
export function needsExpressionDefault(sqlType: string): boolean {
  return TEXT_BLOB_RE.test(sqlType) || /^JSON\b/i.test(sqlType) || GEOMETRY_RE.test(sqlType);
}

/**
 * `defaultValueToSqlLiteral` for MySQL: a string literal also escapes
 * backslashes, which MySQL reads as escapes (unless `NO_BACKSLASH_ESCAPES`) —
 * `'a\\b'` would store `a\b` minus one backslash otherwise.
 */
export function mysqlValueLiteral(designType: string, value: string): string {
  return defaultValueToSqlLiteral(designType, value, mysqlStringLiteral);
}

/**
 * Renders a model value default for a column of `sqlType`: the SQL literal,
 * wrapped in the expression form for the types that require it.
 */
export function mysqlDefaultLiteral(sqlType: string, designType: string, value: string): string {
  const literal = mysqlValueLiteral(designType, value);
  return needsExpressionDefault(sqlType) ? `(${literal})` : literal;
}

/**
 * Type-aware fallback value for a column that must get a value it has no
 * model default for (invented ADD default, NULL backfill before NOT NULL).
 * Every value is legal for its type under strict `sql_mode`.
 */
export function mysqlTypeDefault(sqlType: string, field: TDbFieldMeta): string {
  const type = sqlType.toUpperCase();
  if (type.startsWith("JSON")) {
    return `(${emptyValueLiteral({ ...field, storage: "json" })})`;
  }
  if (GEOMETRY_RE.test(type)) {
    return "(X'E6100000010100000000000000000000000000000000000000')"; // POINT(0, 0), SRID 4326
  }
  if (/^(TIMESTAMP|DATETIME)/.test(type)) {
    return currentTimestampFor(type);
  }
  if (/^DATE\b/.test(type)) {
    return "'1970-01-01'";
  }
  if (/^YEAR\b/.test(type)) {
    return "1970";
  }
  if (/^TIME\b/.test(type)) {
    return "'00:00:00'";
  }
  if (TEXT_BLOB_RE.test(type)) {
    return "('')";
  }
  if (/^(VARCHAR|CHAR|VARBINARY|BINARY|ENUM|SET)\b/.test(type)) {
    return "''";
  }
  if (
    /^(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|DOUBLE|FLOAT|DECIMAL|NUMERIC|REAL|BIT|BOOL)/.test(
      type,
    )
  ) {
    return "0";
  }
  return defaultValueForType(field.designType);
}

// ── Index key-length prefixes ──────────────────────────────

/** InnoDB maximum index key part in bytes (ROW_FORMAT=DYNAMIC/COMPRESSED, the default since 5.7.7). */
export const MYSQL_MAX_KEY_PART_BYTES = 3072;

/** Prefix used for TEXT/BLOB key parts — kept at 255 so existing indexes keep their definition. */
export const MYSQL_TEXT_PREFIX = 255;

/** Bytes per character of a table charset (unknown charsets assume the widest, 4). */
export function mysqlBytesPerChar(charset: string | undefined): number {
  switch ((charset ?? "utf8mb4").toLowerCase()) {
    case "utf8mb4": {
      return 4;
    }
    case "utf8":
    case "utf8mb3": {
      return 3;
    }
    case "latin1":
    case "ascii":
    case "binary": {
      return 1;
    }
    default: {
      return 4;
    }
  }
}

/** Declared character length of a `CHAR(n)` / `VARCHAR(n)` mapped type, else `undefined`. */
export function mysqlCharLength(mappedType: string): number | undefined {
  const m = /^(?:VAR)?CHAR\((\d+)\)/i.exec(mappedType.trim());
  return m ? Number(m[1]) : undefined;
}

/**
 * Key-length prefix a plain/unique index needs for a column of `mappedType`:
 * - `CHAR(n)` / `VARCHAR(n)` within the key-part limit (3072 bytes ÷ bytes per
 *   char: 768 chars on utf8mb4) → no prefix; longer → the full limit (a
 *   shorter constant would needlessly weaken uniqueness);
 * - `BINARY(n)` / `VARBINARY(n)` → same rule with 1 byte per char;
 * - TEXT / BLOB families → 255 (a prefix is mandatory);
 * - everything else (numeric, ENUM, JSON, VECTOR, geometry, …) → never.
 */
export function mysqlIndexPrefix(mappedType: string, bytesPerChar: number): number | undefined {
  const type = mappedType.trim().toUpperCase();
  const chars = mysqlCharLength(type);
  if (chars !== undefined) {
    const limit = Math.floor(MYSQL_MAX_KEY_PART_BYTES / bytesPerChar);
    return chars <= limit ? undefined : limit;
  }
  const bin = /^(?:VAR)?BINARY\((\d+)\)/.exec(type);
  if (bin) {
    return Number(bin[1]) <= MYSQL_MAX_KEY_PART_BYTES ? undefined : MYSQL_MAX_KEY_PART_BYTES;
  }
  if (TEXT_BLOB_RE.test(type)) {
    return MYSQL_TEXT_PREFIX;
  }
  return undefined;
}

/**
 * The ONE column-definition renderer for CREATE TABLE, ADD COLUMN and MODIFY
 * COLUMN. Rules:
 * 1. type from the adapter mapper (vector/encrypted folding);
 * 2. `AUTO_INCREMENT` for `@db.default.increment` columns on `create` and
 *    `modify` — never on `add` (ER 1075 without a key; `rebuildPrimaryKey`
 *    owns the columns entering the key and re-declares them);
 * 3. nullability — `create`: as MySQL infers it (PRIMARY KEY / AUTO_INCREMENT
 *    imply NOT NULL); `add`/`modify`: always explicit (`NULL` matters for
 *    TIMESTAMP under `explicit_defaults_for_timestamp=OFF`, and MySQL rejects
 *    an explicit `NULL` on a key column, so key columns say NOT NULL);
 * 4. DEFAULT — a model default only; NEVER `DEFAULT NULL` (it is the implicit
 *    default of a nullable column, and `NOT NULL DEFAULT NULL` is ER 1067);
 *    expression form for TEXT/BLOB/JSON/GEOMETRY; invented type default for a
 *    required default-less column on `add`;
 * 5. COLLATE (native `@db.mysql.collate` or portable `@db.column.collate`;
 *    a foreign-key column's is the referenced column's);
 * 6. ON UPDATE.
 *
 * A `@db.column.derived` field renders as a VIRTUAL generated
 * column — `type [COLLATE …] GENERATED ALWAYS AS (<json extraction>) VIRTUAL`
 * — with no nullability, DEFAULT, AUTO_INCREMENT or ON UPDATE, on every purpose.
 */
export function buildColumnDefinition(
  field: TDbFieldMeta,
  ctx: TMysqlColumnContext,
): TMysqlColumnDefinition {
  const sqlType = ctx.typeMapper?.(field) ?? mysqlTypeFromField(field);
  const { charsetClause, collateClause } = mysqlColumnCharsetClauses(field, sqlType, ctx);
  if (field.derived) {
    const def = `${qi(field.physicalName)} ${mysqlTypeSql(sqlType)}${charsetClause}${collateClause} GENERATED ALWAYS AS (${derivedColumnExpr(mysqlDialect, field)}) VIRTUAL`;
    return { def, inventedDefault: false };
  }
  const increment = ctx.purpose !== "add" && (ctx.incrementFields?.has(field.path) ?? false);
  // CHARACTER SET is part of the data type: right after it
  let def = `${qi(field.physicalName)} ${mysqlTypeSql(sqlType)}${charsetClause}`;

  if (increment) {
    def += " AUTO_INCREMENT";
  }

  if (ctx.purpose === "create") {
    if (!field.optional && !field.isPrimaryKey && !increment) {
      def += " NOT NULL";
    }
  } else {
    def += !field.optional || field.isPrimaryKey || increment ? " NOT NULL" : " NULL";
  }

  let inventedDefault = false;
  if (field.defaultValue?.kind === "value") {
    def += ` DEFAULT ${mysqlDefaultLiteral(sqlType, field.designType, field.defaultValue.value)}`;
  } else if (field.defaultValue?.kind === "fn") {
    // DB-level defaults for uuid and now; increment is AUTO_INCREMENT above
    if (field.defaultValue.fn === "uuid") {
      def += " DEFAULT (UUID())";
    } else if (field.defaultValue.fn === "now") {
      // A number kept in a column of another type (`@db.mysql.type "BIGINT"`) holds epoch ms.
      const isEpoch = field.designType === "number" && !TEMPORAL_TYPE.test(sqlType);
      def += ` DEFAULT ${isEpoch ? EPOCH_MS_NOW : currentTimestampFor(sqlType)}`;
    }
  } else if (
    ctx.purpose === "add" &&
    !field.optional &&
    !field.isPrimaryKey &&
    !increment &&
    !/^VECTOR\b/i.test(sqlType)
  ) {
    def += ` DEFAULT ${mysqlTypeDefault(sqlType, field)}`;
    inventedDefault = true;
  }

  def += collateClause;

  const onUpdate = ctx.onUpdateFields?.get(field.path);
  if (onUpdate) {
    def += ` ON UPDATE ${mysqlOnUpdateExpr(onUpdate, currentTimestampFor(sqlType))}`;
  }

  return { def, inventedDefault };
}

/** Whether a column declares its own collation (`@db.mysql.collate` or `@db.column.collate`). */
function declaresCollation(field: TDbFieldMeta): boolean {
  return field.collate !== undefined || (field.type?.metadata?.has("db.mysql.collate") ?? false);
}

/**
 * The character set a column declares (`undefined`: the table's). A
 * foreign-key column takes the referenced column's, as MySQL requires of a
 * string foreign key: the referenced field's own `@db.mysql.charset`, else
 * its table's (`ctx.keyTableCharsets`); its own declarations are not used.
 */
export function mysqlColumnCharset(
  field: TDbFieldMeta,
  ctx: Pick<TMysqlColumnContext, "charsetFields" | "keyTableCharsets">,
): string | undefined {
  const keyTarget = field.fkTargetField;
  if (!keyTarget) return ctx.charsetFields?.get(field.path);
  return (
    (keyTarget.type?.metadata?.get("db.mysql.charset") as string | undefined) ??
    ctx.keyTableCharsets?.get(field.path)?.charset
  );
}

/**
 * The ` CHARACTER SET …` and ` COLLATE …` of a column (see
 * {@link mysqlColumnCharset}); a foreign-key column's collation is the
 * referenced field's own, else its table's.
 */
export function mysqlColumnCharsetClauses(
  field: TDbFieldMeta,
  sqlType: string,
  ctx: TMysqlColumnContext,
): { charsetClause: string; collateClause: string } {
  const charset = mysqlColumnCharset(field, ctx);
  const charsetClause = mysqlCharsetClause(sqlType, charset);
  const keyTarget = field.fkTargetField;
  if (!keyTarget) {
    return { charsetClause, collateClause: mysqlCollateClause(field, charset) };
  }
  const ownCharset = keyTarget.type?.metadata?.get("db.mysql.charset") as string | undefined;
  if (declaresCollation(keyTarget)) {
    return { charsetClause, collateClause: mysqlCollateClause(keyTarget, ownCharset) };
  }
  const tableCollation =
    ownCharset === undefined ? ctx.keyTableCharsets?.get(field.path)?.collation : undefined;
  const collateClause =
    tableCollation && CHARACTER_TYPE_RE.test(sqlType)
      ? ` COLLATE ${mysqlName("@db.mysql.collate", tableCollation)}`
      : "";
  return { charsetClause, collateClause };
}

// ── Identifier quoting ──────────────────────────────────────────────────────

/** Escapes a MySQL identifier by doubling backticks. */
export function esc(name: string): string {
  return name.includes("`") ? name.replace(/`/g, "``") : name;
}

/** Backtick-quotes a single identifier. */
export function qi(name: string): string {
  return `\`${esc(name)}\``;
}

/**
 * Backtick-quotes a table name, handling `schema.table` format.
 * Input is a raw name like `mydb.users` or just `users`.
 */
export function quoteTableName(name: string): string {
  const dot = name.indexOf(".");
  if (dot >= 0) {
    return `${qi(name.slice(0, dot))}.${qi(name.slice(dot + 1))}`;
  }
  return qi(name);
}

// ── MySQL dialect ───────────────────────────────────────────────────────────

/** A time the server refuses; for a number added to one MariaDB says "Truncated incorrect DOUBLE value". */
const BAD_TIME =
  /^(?:Incorrect (?:datetime|timestamp|date) value|Truncated incorrect DOUBLE value: '\d{4}-\d\d-\d\d )/i;

export const mysqlDialect: SqlDialect = {
  quoteIdentifier(name: string) {
    return qi(name);
  },
  quoteTable(name: string) {
    return quoteTableName(name);
  },
  insertDefaults(rows: number) {
    return `() VALUES ${Array.from({ length: rows }, () => "()").join(", ")}`;
  },
  unlimitedLimit: "18446744073709551615",
  stringLiteral: mysqlStringLiteral,
  derivedMergeHint(alias: string) {
    return `/*+ MERGE(${qi(alias)}) */`;
  },
  // an exact decimal literal is mysql2's to inline — never JSON
  toValue: (value: unknown) => (value instanceof MysqlExactNumber ? value : toSqlValue(value)),
  toParam(value: unknown) {
    if (value === undefined) {
      return null;
    }
    return typeof value === "boolean" ? (value ? 1 : 0) : value;
  },
  // MariaDB has no FOR SHARE, MySQL no NOWAIT / SKIP LOCKED after the older words; each skips the
  // comment of the other
  shareLock: "/*!80001 FOR SHARE */ /*M! LOCK IN SHARE MODE */",
  regex(quotedCol: string, value: unknown): TSqlFragment {
    // Flags are ignored — MySQL REGEXP case-sensitivity is determined by column collation
    const { pattern } = parseRegexString(value);
    return { sql: `${quotedCol} REGEXP ?`, params: [pattern] };
  },
  integerText: (expr: string) => `CAST(CAST(${expr} AS SIGNED) AS CHAR)`,
  // No `anyValue`: MySQL's ANY_VALUE() is rejected by HAVING (`Unknown column` for the derived
  // column), and MIN works over every MySQL column type a first / last can read.
  // A value of the request the server refuses: 1690 (`DOUBLE value is out of
  // range`, an overflow in aggregate arithmetic), 1264 (outside its column's
  // range), 1406 (longer than its column), a `$regex` pattern it cannot
  // compile — each fault of one has an errno of its own under one code prefix.
  mapQueryError(error: unknown, arithmetic: boolean) {
    const err = error as {
      errno?: unknown;
      code?: unknown;
      message?: string;
      sqlMessage?: string;
    } | null;
    if (err?.errno === 1690 && arithmetic) return arithOverflowError();
    if (err?.errno === 1690 || err?.errno === 1264) return numericOutOfRangeError();
    const invalid =
      err?.errno === 1406
        ? "Value too long"
        : typeof err?.code === "string" && err.code.startsWith("ER_REGEXP")
          ? "Invalid pattern ($regex)"
          : // 1292 a write, 1525 a comparison: a time a TIMESTAMP / DATETIME cannot hold
            (err?.errno === 1292 || err?.errno === 1525) && BAD_TIME.test(err.sqlMessage ?? "")
            ? "Invalid date or time"
            : undefined;
    return invalid === undefined
      ? undefined
      : new DbError("INVALID_QUERY", [
          { path: "", message: `${invalid}: ${err!.sqlMessage ?? err!.message}` },
        ]);
  },
  // Spherical circle search on a POINT SRID 4326 column. POINT(x, y) builds
  // the query point in MySQL's internal axis order (x=lng, y=lat — the SRS
  // lat-lng axis order applies only to WKT/WKB import/export).
  geoWithin(quotedCol: string, circle: TGeoCircle): TSqlFragment {
    const dist = mysqlGeoDistanceExpr(quotedCol, circle.center);
    return { sql: `${dist.sql} <= ?`, params: [...dist.params, circle.radius] };
  },
  calendarBucket: mysqlCalendarBucket,
  // Why MySQL needs it: see `SqlDialect.bucketAliasInHaving`.
  bucketAliasInHaving: true,
  jsonExtract: mysqlJsonExtract,
  // Schema sync's copy out of a JSON text column
  jsonExtractText: (quotedCol, path) => {
    const e = `JSON_EXTRACT(${quotedCol}, ${jsonDollarPath(path, mysqlStringLiteral)})`;
    return `CASE WHEN JSON_TYPE(${e}) = 'NULL' THEN NULL ELSE JSON_UNQUOTE(${e}) END`;
  },
  jsonExtractValue: (quotedCol, path) => {
    const e = `JSON_EXTRACT(${quotedCol}, ${jsonDollarPath(path, mysqlStringLiteral)})`;
    return `CASE WHEN JSON_TYPE(${e}) = 'NULL' THEN NULL ELSE ${e} END`;
  },
  jsonFromText: (quotedCol) =>
    `IF(JSON_VALID(${quotedCol}), ${quotedCol}, JSON_QUOTE(${quotedCol}))`,
  // DOUBLE (not DECIMAL): no `div_precision_increment` rounding (MySQL 8.0.17+)
  castDouble: (expr: string) => `CAST(${expr} AS DOUBLE)`,
  // No aggregate FILTER clause: a conditional aggregate's argument is
  // `CASE WHEN "c" THEN x END`.
  conditionalAggregate: "case",
  // Native multi-column COUNT(DISTINCT), which skips a row with any NULL
  // column; a condition gates each column.
  countDistinctColumns: (columns, when) =>
    `COUNT(DISTINCT ${columns.map((c) => (when ? `CASE WHEN ${when} THEN ${c} END` : c)).join(", ")})`,
  createViewPrefix: "CREATE OR REPLACE VIEW",
  // `@db.schema` qualifies a view's sources
  schemaQualified: true,
};

// ── JSON leaf extraction (views) ────────────────────────────────────────────

/** `JSON_TYPE()` names of JSON numbers (MariaDB reports only INTEGER / DOUBLE). */
const MYSQL_JSON_NUMBER_TYPES = "'INTEGER', 'UNSIGNED INTEGER', 'DOUBLE', 'DECIMAL'";

/**
 * Typed read of a JSON leaf (`SqlDialect.jsonExtract`), MySQL and MariaDB:
 * `JSON_TYPE()` guards the declared type, so a missing path, JSON `null` or
 * another JSON type yields NULL (no coercion). Numbers convert with `+ 0`
 * (a double) and booleans come back as 1/0 (the comparison's own result) —
 * the view's boolean formatter converts them. Avoids `CAST(… AS DOUBLE)` (MySQL 8.0.17+) and
 * `CAST(… AS JSON)` (not in MariaDB).
 */
function mysqlJsonExtract(quotedCol: string, path: readonly string[], type: TViewJsonType): string {
  const e = `JSON_EXTRACT(${quotedCol}, ${jsonDollarPath(path, mysqlStringLiteral)})`;
  const t = `JSON_TYPE(${e})`;
  switch (type) {
    case "string": {
      return `CASE ${t} WHEN 'STRING' THEN JSON_UNQUOTE(${e}) END`;
    }
    case "number": {
      return `CASE WHEN ${t} IN (${MYSQL_JSON_NUMBER_TYPES}) THEN ${e} + 0 END`;
    }
    case "boolean": {
      return `CASE ${t} WHEN 'BOOLEAN' THEN JSON_UNQUOTE(${e}) = 'true' END`;
    }
    default: {
      return type satisfies never;
    }
  }
}

// ── Calendar buckets ────────────────────────────────────────────────────────

/** A `TIMESTAMP` / `DATETIME` column type, with its optional fractional-seconds precision. */
const TEMPORAL_TYPE = /^\s*(?:TIMESTAMP|DATETIME)\s*(?:\(\s*(\d)\s*\))?\s*$/i;

/** The current time as epoch ms, as a column's expression default. */
const EPOCH_MS_NOW = "(CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED))";

/** {@link EPOCH_MS_NOW} as a server prints it back (lower case, parentheses of its own). */
export const EPOCH_MS_NOW_PRINTED =
  /^cast\(\(?unix_timestamp\((?:now|current_timestamp)\(3\)\) \* 1000\)? as signed(?: integer)?\)$/;

/**
 * `CURRENT_TIMESTAMP` at the precision of the TIMESTAMP / DATETIME column
 * type `sqlType` — MySQL requires a column's `DEFAULT` / `ON UPDATE`
 * `CURRENT_TIMESTAMP(n)` to carry the column's own precision (`TIMESTAMP(3)`
 * rejects a bare `CURRENT_TIMESTAMP`).
 */
export function currentTimestampFor(sqlType: string): string {
  const fsp = Number(TEMPORAL_TYPE.exec(sqlType)?.[1] ?? 0);
  return fsp > 0 ? `CURRENT_TIMESTAMP(${fsp})` : "CURRENT_TIMESTAMP";
}

/**
 * Fractional-seconds precision (0–6) of a `number` field stored as a native
 * MySQL `TIMESTAMP` / `DATETIME`, else `undefined`: a `@db.mysql.type`
 * `TIMESTAMP[(n)]` / `DATETIME[(n)]` override, or `@db.default.now` without
 * an override (`TIMESTAMP`, whole seconds). A view column holding a table
 * field's values has that field's storage (`viewSourceField`).
 */
export function mysqlTemporalFsp(field: TDbFieldMeta): number | undefined {
  const fd = field.viewSourceField ?? field;
  if (fd.designType !== "number") {
    return undefined;
  }
  const override = fd.type?.metadata?.get("db.mysql.type") as string | undefined;
  if (override) {
    const m = TEMPORAL_TYPE.exec(override);
    return m ? Number(m[1] ?? 0) : undefined;
  }
  return fd.defaultValue?.kind === "fn" && fd.defaultValue.fn === "now" ? 0 : undefined;
}

/**
 * Whether a field is stored as a native MySQL `TIMESTAMP` / `DATETIME`: a
 * `number` with `@db.default.now` (→ `TIMESTAMP`) or with a `@db.mysql.type`
 * TIMESTAMP / DATETIME override (see {@link mysqlTemporalFsp}). The adapter
 * writes such values as UTC `'YYYY-MM-DD HH:MM:SS[.fff]'` strings and reads
 * them back as epoch ms; every other numeric timestamp is a DOUBLE / BIGINT
 * epoch-ms column.
 */
export function isMysqlTimestampColumn(fd: TDbFieldMeta): boolean {
  return mysqlTemporalFsp(fd) !== undefined;
}

/** {@link BUCKET_MAX_INSTANT} as a MySQL DATETIME literal. */
const MYSQL_BUCKET_MAX = new Date(BUCKET_MAX_INSTANT).toISOString().slice(0, 19).replace("T", " ");

/** `'1970-01-01 00:00:00'` as a DATETIME: the base for epoch arithmetic free of the session zone. */
const MYSQL_EPOCH = "CAST('1970-01-01 00:00:00' AS DATETIME)";

/**
 * The wall time of `utc` in `zone` (both SQL). `CONVERT_TZ` of MariaDB ends in 2038 and returns
 * a later time unchanged: there the offset is taken at the end of 2037 at the latest, which is
 * the one MySQL applies from then on (time zone tables end in 2037).
 */
function localTime(utc: string, zone: string): string {
  const at = `LEAST(${utc}, CAST('2037-12-31 00:00:00' AS DATETIME))`;
  const offset = `TIMESTAMPDIFF(SECOND, ${at}, CONVERT_TZ(${at}, '+00:00', ${zone}))`;
  return `/*!80003 CONVERT_TZ(${utc}, '+00:00', ${zone}) */ /*M! (${utc} + INTERVAL ${offset} SECOND) */`;
}

/**
 * Calendar-bucket label: TEXT `'YYYY-MM-DD'` — the local date of the
 * bucket's first day in `b.tz` — or, for `hour`, `'YYYY-MM-DDTHH:00'` — the
 * local wall-clock hour — or NULL for a NULL source or one outside
 * `[BUCKET_MIN_INSTANT, BUCKET_MAX_INSTANT)`.
 *
 * The source's UTC wall time `U` (a DATETIME) depends on storage:
 * - DOUBLE / BIGINT epoch ms: `epoch + INTERVAL FLOOR(col / 1000) SECOND`
 *   (never `FROM_UNIXTIME`, which converts to the session zone);
 * - native `TIMESTAMP` ({@link isMysqlTimestampColumn}): `CAST(col AS DATETIME)`
 *   — the session-zone rendering, which is exactly the UTC string the adapter
 *   wrote and parses back on read, so the label agrees with the value reads
 *   return whatever the server's session zone is (`UNIX_TIMESTAMP(col)` would
 *   agree only under a UTC session zone).
 *
 * The local wall time is `CONVERT_TZ(U, '+00:00', '<tz>')`, or `U` for `UTC`
 * (no time zone tables needed) — UTC → local is never ambiguous, so a
 * `+05:30` zone's hour starts at :30 UTC and a DST fall-back's repeated hour
 * is one label. The hour is formatted from it; the other units truncate
 * its `DATE()` with calendar arithmetic. `CONVERT_TZ`
 * returns NULL when the zone is unknown to the
 * server and its input unchanged outside its range — `MysqlAdapter` probes
 * each zone before running the query (`BUCKET_TZ_UNAVAILABLE`).
 *
 * Parameter-free (the zone is an inlined, charset-checked literal), so the
 * SELECT and GROUP BY renderings are identical (`ONLY_FULL_GROUP_BY`).
 */
export function mysqlCalendarBucket(quotedCol: string, b: TResolvedBucket): string {
  let utc: string;
  let inRange: string;
  if (isMysqlTimestampColumn(b.fd)) {
    utc = `CAST(${quotedCol} AS DATETIME)`;
    // TIMESTAMP storage ends in 2038, far below BUCKET_MAX_INSTANT; a
    // DATETIME override reaches year 9999 and needs the upper bound too.
    const storage = b.fd.viewSourceField ?? b.fd;
    inRange = /^\s*datetime/i.test(storage.type?.metadata?.get("db.mysql.type") ?? "")
      ? `${utc} >= '1970-01-02 00:00:00' AND ${utc} < '${MYSQL_BUCKET_MAX}'`
      : `${utc} >= '1970-01-02 00:00:00'`;
  } else {
    utc = `(${MYSQL_EPOCH} + INTERVAL FLOOR(${quotedCol} / 1000) SECOND)`;
    inRange = `${quotedCol} >= ${BUCKET_MIN_INSTANT} AND ${quotedCol} < ${BUCKET_MAX_INSTANT}`;
  }
  const wall = b.tz === "UTC" ? utc : localTime(utc, sqlTimeZoneLiteral(b.tz));
  const local = `DATE(${wall})`;
  let value: string;
  let format = "%Y-%m-%d";
  switch (b.unit) {
    case "hour": {
      value = wall;
      format = "%Y-%m-%dT%H:00";
      break;
    }
    case "day": {
      value = local;
      break;
    }
    case "week": {
      // WEEKDAY: 0 = Monday, so WEEKDAY + 1 is the ISO weekday
      value = `DATE_SUB(${local}, INTERVAL ((WEEKDAY(${local}) + 1 - ${b.weekStartIso} + 7) % 7) DAY)`;
      break;
    }
    case "month": {
      value = `DATE_SUB(${local}, INTERVAL DAYOFMONTH(${local}) - 1 DAY)`;
      break;
    }
    case "quarter": {
      value = `(MAKEDATE(YEAR(${local}), 1) + INTERVAL (QUARTER(${local}) - 1) QUARTER)`;
      break;
    }
    case "year": {
      value = `MAKEDATE(YEAR(${local}), 1)`;
      break;
    }
    default: {
      throw new Error(`Unhandled calendar bucket unit "${String(b.unit satisfies never)}"`);
    }
  }
  return `CASE WHEN ${inRange} THEN DATE_FORMAT(${value}, '${format}') END`;
}

// ── Geo helpers (native POINT SRID 4326) ────────────────────────────────────

/**
 * Spherical distance in meters from a POINT column to a query point.
 * Used as the `distExpr` of the shared geo search builder.
 */
export function mysqlGeoDistanceExpr(quotedCol: string, point: [number, number]): TSqlFragment {
  return {
    // MariaDB has no ST_SRID(point, srid) and compares points of any SRID
    sql: `ST_Distance_Sphere(${quotedCol}, /*!80003 ST_SRID( */ POINT(?, ?) /*!80003 , 4326) */)`,
    params: [point[0], point[1]],
  };
}

/**
 * Encodes a `[lng, lat]` tuple in MySQL's internal geometry format
 * (4-byte SRID LE + WKB point) — geometry columns accept it directly as a
 * binary parameter, bypassing the WKT/WKB axis-order pitfalls entirely.
 */
export function geoPointToMysqlInternal(point: [number, number]): Buffer {
  const buf = Buffer.alloc(25);
  buf.writeUInt32LE(4326, 0);
  buf.writeUInt8(1, 4); // little-endian flag
  buf.writeUInt32LE(1, 5); // geometry type: point
  buf.writeDoubleLE(point[0], 9); // x = longitude (internal storage order)
  buf.writeDoubleLE(point[1], 17); // y = latitude
  return buf;
}

/**
 * Decodes a geo read value back to `[lng, lat]`. The mysql2 driver parses
 * POINT columns to `{x, y}` objects (internal order: x=lng, y=lat); raw
 * internal-format buffers are handled for drivers that don't.
 */
export function mysqlGeoValueToPoint(value: unknown): [number, number] | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { x?: unknown }).x === "number" &&
    typeof (value as { y?: unknown }).y === "number"
  ) {
    return [(value as { x: number }).x, (value as { y: number }).y];
  }
  if (value instanceof Uint8Array && value.length >= 25) {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const littleEndian = buf.readUInt8(4) === 1;
    const type = littleEndian ? buf.readUInt32LE(5) : buf.readUInt32BE(5);
    if ((type & 0xff) === 1) {
      const x = littleEndian ? buf.readDoubleLE(9) : buf.readDoubleBE(9);
      const y = littleEndian ? buf.readDoubleLE(17) : buf.readDoubleBE(17);
      return [x, y];
    }
  }
  return undefined;
}

// ── Pre-bound DML builders ──────────────────────────────────────────────────

/**
 * Builds an INSERT statement.
 */
export function buildInsert(table: string, data: Record<string, unknown>): TSqlFragment {
  return _buildInsert(mysqlDialect, table, data);
}

/** Multi-row INSERT over `columns` (a missing column → `DEFAULT`). */
export function buildInsertMany(
  table: string,
  rows: readonly Record<string, unknown>[],
  columns: readonly string[],
): TSqlFragment {
  return _buildInsertMany(mysqlDialect, table, rows, columns);
}

/**
 * Builds a SELECT statement with optional sort, limit, offset, projection.
 */
export function buildSelect(
  table: TSqlFromSource,
  where: TSqlFragment,
  controls?: DbControls,
  lock?: TDbReadLock,
  defaultOrder?: TSqlFragment,
): TSqlFragment {
  return _buildSelect(mysqlDialect, table, where, controls, lock, defaultOrder);
}

/**
 * Builds an UPDATE ... SET ... WHERE statement with optional [ORDER BY …] LIMIT.
 */
// oxlint-disable-next-line max-params
export function buildUpdate(
  table: string,
  data: Record<string, unknown>,
  where: TSqlFragment,
  limit?: number | TSqlWriteLimit,
  ops?: TFieldOps,
  versionColumn?: string,
  expectedVersion?: number,
): TSqlFragment {
  return _buildUpdate(mysqlDialect, table, data, where, limit, ops, versionColumn, expectedVersion);
}

/**
 * Builds a DELETE ... WHERE statement with optional [ORDER BY …] LIMIT.
 */
export function buildDelete(
  table: string,
  where: TSqlFragment,
  limit?: number | TSqlWriteLimit,
): TSqlFragment {
  return _buildDelete(mysqlDialect, table, where, limit);
}

/** `ORDER BY … LIMIT n` of a bounded write, `undefined` when unbounded. */
export function writeLimitClause(bound: TDbWriteLimit | undefined): TSqlWriteLimit | undefined {
  return (
    bound && {
      count: writeLimitCount(bound),
      orderBy: orderByList(mysqlDialect, bound.sort, bound.nulls),
    }
  );
}

/**
 * Builds a CREATE OR REPLACE VIEW statement from a view plan and column mappings.
 */
export function buildCreateView(
  viewName: string,
  plan: TViewPlan,
  columns: TViewColumnMapping[],
  resolveFieldRef: (ref: AtscriptQueryFieldRef) => string,
): string {
  return _buildCreateView(mysqlDialect, viewName, plan, columns, resolveFieldRef);
}

/**
 * Builds a SELECT ... GROUP BY statement with aggregate functions.
 */
export function buildAggregateSelect(
  table: TSqlFromSource,
  where: TSqlFragment,
  controls: DbControls,
): TSqlFragment {
  return _buildAggregateSelect(mysqlDialect, table, where, controls);
}

/**
 * Builds a COUNT query for the number of distinct groups.
 */
export function buildAggregateCount(
  table: TSqlFromSource,
  where: TSqlFragment,
  controls: DbControls,
): TSqlFragment {
  return _buildAggregateCount(mysqlDialect, table, where, controls);
}

// ── MySQL-specific ──────────────────────────────────────────────────────────

/** Character-typed columns (the ones a `CHARACTER SET` applies to). */
const CHARACTER_TYPE_RE = /^(VAR)?CHAR\b|^(TINY|MEDIUM|LONG)?TEXT\b|^(ENUM|SET)\b/i;

/**
 * ` CHARACTER SET <charset>` for a character-typed column with a field-level
 * `@db.mysql.charset`, else `""`.
 */
export function mysqlCharsetClause(sqlType: string, charset: string | undefined): string {
  return charset && CHARACTER_TYPE_RE.test(sqlType)
    ? ` CHARACTER SET ${mysqlName("@db.mysql.charset", charset)}`
    : "";
}

/**
 * The column's ` COLLATE …`: a native `@db.mysql.collate`, else the portable
 * `@db.column.collate` — in the column's `charset` when it sets one
 * (`nocase` → `<charset>_general_ci`, `binary` → `<charset>_bin`,
 * `unicode` → `<charset>_unicode_ci`), else in `utf8mb4`.
 */
export function mysqlCollateClause(field: TDbFieldMeta, charset?: string): string {
  const nativeCollate = field.type?.metadata?.get("db.mysql.collate") as string | undefined;
  if (nativeCollate) {
    return ` COLLATE ${nativeCollate}`;
  }
  if (!field.collate) return "";
  const collation = collationToMysql(field.collate);
  return ` COLLATE ${charset ? collation.replace(/^utf8mb4_/, `${charset}_`) : collation}`;
}

/**
 * The collation a table gets when only its character set is declared:
 * `utf8mb4_unicode_ci` for `utf8mb4` (the adapter's default), else none —
 * MySQL then applies the set's own default collation.
 */
export function mysqlDefaultCollation(charset: string): string | undefined {
  return charset.toLowerCase() === "utf8mb4" ? "utf8mb4_unicode_ci" : undefined;
}

/**
 * Maps portable collation values to MySQL collation names.
 */
export function collationToMysql(collation: TDbCollation): string {
  switch (collation) {
    case "binary": {
      return "utf8mb4_bin";
    }
    case "nocase": {
      return "utf8mb4_general_ci";
    }
    case "unicode": {
      return "utf8mb4_unicode_ci";
    }
    default: {
      return "utf8mb4_unicode_ci";
    }
  }
}

/** Maps integer primitive tags to MySQL integer types. */
function intTypeFromTags(tags: Set<string> | undefined, unsigned: boolean): string {
  if (tags?.has("int8")) {
    return unsigned ? "TINYINT UNSIGNED" : "TINYINT";
  }
  if (tags?.has("uint8") || tags?.has("byte")) {
    return "TINYINT UNSIGNED";
  }
  if (tags?.has("int16")) {
    return unsigned ? "SMALLINT UNSIGNED" : "SMALLINT";
  }
  if (tags?.has("uint16") || tags?.has("port")) {
    return "SMALLINT UNSIGNED";
  }
  if (tags?.has("int32")) {
    return unsigned ? "INT UNSIGNED" : "INT";
  }
  if (tags?.has("uint32")) {
    return "INT UNSIGNED";
  }
  if (tags?.has("int64")) {
    return unsigned ? "BIGINT UNSIGNED" : "BIGINT";
  }
  if (tags?.has("uint64")) {
    return "BIGINT UNSIGNED";
  }
  return unsigned ? "INT UNSIGNED" : "INT";
}

/**
 * Maps an Atscript field descriptor to a MySQL column type.
 *
 * Reads `designType`, primitive tags (via `type.type.tags`), and annotations
 * from field metadata to produce the most specific MySQL type.
 *
 * `keyed` marks a column a foreign key references (the adapter knows it
 * from its space); a referencing column takes its type through
 * `field.fkTargetField`. A keyed string is never TEXT: a foreign key needs
 * both sides indexed in full, and MySQL indexes TEXT only by a prefix.
 */
export function mysqlTypeFromField(field: TDbFieldMeta, keyed = false): string {
  // FK fields inherit their DB type from the referenced target column
  if (field.fkTargetField) {
    return mysqlTypeFromField(field.fkTargetField, true);
  }

  const tags = field.type?.type?.tags as Set<string> | undefined;
  const metadata = field.type?.metadata;

  // MySQL-specific type override: @db.mysql.type "MEDIUMTEXT"
  const mysqlTypeOverride = metadata?.get("db.mysql.type") as string | undefined;
  if (mysqlTypeOverride) {
    return mysqlTypeOverride;
  }

  // db.geoPoint → native geographic point (encrypted geo keeps its envelope type)
  if (field.isGeoPoint && !field.encrypted) {
    return "POINT SRID 4326";
  }

  // Unsigned modifier: @db.mysql.unsigned
  const unsigned = metadata?.has("db.mysql.unsigned") ?? false;

  // Precision for decimals: @db.column.precision 10, 2
  const precision = metadata?.get("db.column.precision") as
    | { precision: number; scale: number }
    | undefined;

  switch (field.designType) {
    case "number": {
      if (precision) {
        return `DECIMAL(${precision.precision},${precision.scale})`;
      }
      // AUTO_INCREMENT requires an integer type — DOUBLE is invalid
      if (field.defaultValue?.kind === "fn" && field.defaultValue.fn === "increment") {
        return unsigned ? "BIGINT UNSIGNED" : "BIGINT";
      }
      // @db.default.now fields are timestamps, not floats
      if (isMysqlTimestampColumn(field)) {
        return "TIMESTAMP";
      }
      // number.int has designType "number" but carries the "int" tag —
      // delegate to integer type logic for sized int tags and unsigned
      if (tags?.has("int")) {
        return intTypeFromTags(tags, unsigned);
      }
      return "DOUBLE";
    }
    case "integer": {
      return intTypeFromTags(tags, unsigned);
    }
    case "decimal": {
      if (precision) {
        return `DECIMAL(${precision.precision},${precision.scale})`;
      }
      return "DECIMAL(10,2)";
    }
    case "long": {
      // a signed 64-bit integer; AUTO_INCREMENT with @db.default.increment
      return unsigned ? "BIGINT UNSIGNED" : "BIGINT";
    }
    case "boolean": {
      return "TINYINT(1)";
    }
    case "string": {
      // char primitive → CHAR(1)
      if (tags?.has("char")) {
        return "CHAR(1)";
      }
      // Check maxLength annotation to decide VARCHAR vs TEXT
      // Compiled format: { length: number; message?: string }
      const maxLen = (metadata?.get("expect.maxLength") as { length: number } | undefined)?.length;
      if (maxLen !== undefined && maxLen <= 65535) {
        return `VARCHAR(${maxLen})`;
      }
      if (maxLen !== undefined && maxLen > 65535) {
        return "LONGTEXT";
      }
      // A uuid-defaulted string holds a 36-character UUID — as a primary key,
      // a referenced key or a plain column
      if (field.defaultValue?.kind === "fn" && field.defaultValue.fn === "uuid") {
        return "CHAR(36)";
      }
      // MySQL rejects TEXT for primary keys and columns with DEFAULT values;
      // a derived (generated) string column is VARCHAR too, so a plain index
      // on it needs no key-length prefix, and so is a keyed one (declare
      // @expect.maxLength to size it)
      if (keyed || field.isPrimaryKey || field.defaultValue || field.derived) {
        return "VARCHAR(255)";
      }
      return "TEXT";
    }
    case "json":
    case "object":
    case "array": {
      return "JSON";
    }
    default: {
      if (keyed || field.isPrimaryKey || field.defaultValue) {
        return "VARCHAR(255)";
      }
      return "TEXT";
    }
  }
}

/**
 * Builds a CREATE TABLE IF NOT EXISTS statement with MySQL options.
 */
export function buildCreateTable(
  table: string,
  fields: readonly TDbFieldMeta[],
  foreignKeys?: ReadonlyMap<string, TDbForeignKey>,
  options?: TMysqlTableOptions,
): string {
  const primaryKeys = fields.filter((f) => f.isPrimaryKey);
  const ctx: TMysqlColumnContext = {
    incrementFields: options?.incrementFields,
    onUpdateFields: options?.onUpdateFields,
    charsetFields: options?.charsetFields,
    keyTableCharsets: options?.keyTableCharsets,
    typeMapper: options?.typeMapper,
    purpose: "create",
  };

  const colDefs = fields
    .filter((f) => !f.ignored)
    .map((f) => ({ name: f.physicalName, def: buildColumnDefinition(f, ctx).def }));
  const constraints: string[] = [];

  // Primary key constraint
  if (primaryKeys.length === 1) {
    const pk = colDefs.find((c) => c.name === primaryKeys[0].physicalName);
    if (pk) {
      pk.def += " PRIMARY KEY";
    }
  } else if (primaryKeys.length > 1) {
    const pkCols = primaryKeys.map((pk) => qi(pk.physicalName)).join(", ");
    constraints.push(`PRIMARY KEY (${pkCols})`);
  }

  // Foreign key constraints — members of a foreign-key cycle are created
  // without the inline constraints to each other (added by syncForeignKeys)
  if (foreignKeys) {
    for (const fk of foreignKeys.values()) {
      if (options?.deferForeignKeysTo?.has(fk.targetTable)) {
        continue;
      }
      constraints.push(foreignKeySql(qi, fk));
    }
  }

  const body = [...colDefs.map((c) => c.def), ...constraints].join(", ");
  let sql = `CREATE TABLE IF NOT EXISTS ${quoteTableName(table)} (${body})`;

  // Table options
  // A character set without a collation takes the set's own default
  // collation (MySQL refuses a collation of another set).
  const engine = options?.engine ?? "InnoDB";
  const charset = options?.charset ?? "utf8mb4";
  const collation = options?.collation ?? mysqlDefaultCollation(charset);
  sql += ` ENGINE=${engine} DEFAULT CHARSET=${charset}`;
  if (collation) sql += ` COLLATE=${collation}`;

  if (options?.autoIncrementStart !== undefined) {
    sql += ` AUTO_INCREMENT=${options.autoIncrementStart}`;
  }

  return sql;
}
