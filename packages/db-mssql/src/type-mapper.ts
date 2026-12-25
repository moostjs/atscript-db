import type { TDbCollation, TDbFieldMeta } from "@atscript/db";

import { MSSQL_COLLATION_RE } from "./annotation-values";
import { canonicalTypeText } from "./sync/live-type";

/** The longest `NVARCHAR(n)`; a longer `@expect.maxLength` is `NVARCHAR(MAX)`. */
const NVARCHAR_MAX_LENGTH = 4000;

/** Unbounded text: a text field without a length that is not keyed (rule 3). */
export const MAX_TEXT_TYPE = "NVARCHAR(MAX)";

/**
 * Keyed text without a length of its own (rule 3): an index member, a
 * foreign-key target, a primary-key part, a field with a default —
 * `NVARCHAR(MAX)` cannot be an index key.
 */
export const KEY_TEXT_TYPE = "NVARCHAR(255)";

/**
 * A `@db.column.derived` text column without a length of its own (rule 24):
 * as wide as the `JSON_VALUE` it reads, so no value is cut. Indexed, a value
 * over 1,700 bytes is refused when its row is written (rule 21).
 */
export const DERIVED_TEXT_TYPE = "NVARCHAR(4000)";

/** A text type: `NVARCHAR(…)`, `VARCHAR(…)`, `NCHAR(…)`, `CHAR(…)` — what takes a COLLATE clause. */
export function isTextType(sqlType: string): boolean {
  return /^N?(VAR)?CHAR\b/i.test(sqlType);
}

/**
 * Maps a field to its SQL Server column type.
 *
 * - A foreign key's column has its target's type (`keyed`), whose type,
 *   length and collation SQL Server requires to match.
 * - `@db.mssql.type` is used as written, in the spelling introspection reads
 *   (`canonicalTypeText`: upper case, no spaces, synonyms resolved).
 * - `number`: `DECIMAL(p,s)` with `@db.column.precision`, `BIGINT` for an
 *   increment, a timestamp or `@db.default.now` (epoch milliseconds), sized
 *   integers by their tags, else `FLOAT`.
 * - `string`: `NCHAR(1)` for a `char`, `NVARCHAR(n)` with
 *   `@expect.maxLength` (≤ 4000, else `NVARCHAR(MAX)`), `NCHAR(36)` for a
 *   uuid default, {@link DERIVED_TEXT_TYPE} for a derived column,
 *   {@link KEY_TEXT_TYPE} when keyed — a primary key, a default, or `keyed`
 *   (an index member or a foreign-key target): `NVARCHAR(MAX)` cannot be an
 *   index key — else `NVARCHAR(MAX)`.
 * - `decimal` `DECIMAL(10,2)` unless `@db.column.precision`, `long`
 *   `BIGINT`, `boolean` `BIT`, `db.geoPoint` `GEOGRAPHY`; JSON, objects and
 *   arrays `NVARCHAR(MAX)`.
 *
 * Encrypted and vector fields are the adapter's (`NVARCHAR(MAX)`).
 */
export function mssqlTypeFromField(field: TDbFieldMeta, keyed = false): string {
  if (field.fkTargetField) {
    return mssqlTypeFromField(field.fkTargetField, true);
  }

  const tags = field.type?.type?.tags as Set<string> | undefined;
  const metadata = field.type?.metadata;

  const override = metadata?.get("db.mssql.type") as string | undefined;
  if (override) {
    return canonicalTypeText(override);
  }

  if (field.isGeoPoint && !field.encrypted) {
    return "GEOGRAPHY";
  }

  const precision = metadata?.get("db.column.precision") as
    | { precision: number; scale: number }
    | undefined;
  const defaultFn = field.defaultValue?.kind === "fn" ? field.defaultValue.fn : undefined;
  const keyLength = keyed || field.isPrimaryKey || !!field.defaultValue;

  switch (field.designType) {
    case "number": {
      if (precision) {
        return `DECIMAL(${precision.precision},${precision.scale})`;
      }
      if (defaultFn === "increment" || defaultFn === "now" || tags?.has("timestamp")) {
        return "BIGINT";
      }
      return tags?.has("int") ? intType(tags) : "FLOAT";
    }
    case "integer": {
      return intType(tags);
    }
    case "decimal": {
      return precision ? `DECIMAL(${precision.precision},${precision.scale})` : "DECIMAL(10,2)";
    }
    case "long": {
      return "BIGINT";
    }
    case "boolean": {
      return "BIT";
    }
    case "string": {
      if (tags?.has("char")) {
        return "NCHAR(1)";
      }
      const maxLen = (metadata?.get("expect.maxLength") as { length: number } | undefined)?.length;
      if (maxLen !== undefined) {
        return maxLen <= NVARCHAR_MAX_LENGTH ? `NVARCHAR(${maxLen})` : "NVARCHAR(MAX)";
      }
      if (defaultFn === "uuid") {
        return "NCHAR(36)";
      }
      if (field.derived) {
        return DERIVED_TEXT_TYPE;
      }
      return keyLength ? KEY_TEXT_TYPE : MAX_TEXT_TYPE;
    }
    case "json":
    case "object":
    case "array": {
      return MAX_TEXT_TYPE;
    }
    default: {
      // a union of primitives: text
      return keyLength ? KEY_TEXT_TYPE : MAX_TEXT_TYPE;
    }
  }
}

/**
 * The integer type of the size tags. TINYINT is unsigned on SQL Server, so a
 * signed `int8` is a SMALLINT; `uint32` and wider are BIGINT.
 */
function intType(tags: Set<string> | undefined): string {
  if (tags?.has("uint8") || tags?.has("byte")) return "TINYINT";
  if (tags?.has("int8") || tags?.has("int16")) return "SMALLINT";
  if (tags?.has("uint32") || tags?.has("int64") || tags?.has("uint64")) return "BIGINT";
  return "INT";
}

/**
 * The SQL Server collation of a portable `@db.column.collate` value:
 * `binary` → `Latin1_General_100_BIN2` (case- and accent-sensitive), `nocase`
 * and `unicode` → `Latin1_General_100_CI_AS_SC`.
 */
export function collationToMssql(collation: TDbCollation): string {
  return collation === "binary" ? "Latin1_General_100_BIN2" : "Latin1_General_100_CI_AS_SC";
}

/**
 * The collation a field declares itself — `@db.mssql.collate`, else its
 * `@db.column.collate` mapped by {@link collationToMssql} — or `undefined`
 * (the database's default).
 *
 * @throws for a `@db.mssql.collate` that is no collation name (the compiler
 *   refuses it; this guards metadata built without it)
 */
export function mssqlCollation(field: TDbFieldMeta): string | undefined {
  const native = field.type?.metadata?.get("db.mssql.collate") as string | undefined;
  if (native) {
    if (!MSSQL_COLLATION_RE.test(native)) {
      throw new Error(`@db.mssql.collate "${native}" is not a collation name (letters, digits, _)`);
    }
    return native;
  }
  return field.collate ? collationToMssql(field.collate) : undefined;
}

/**
 * The declared collation of `field`'s column (when text), `undefined` for
 * the database's. A foreign key's column takes its target's collation,
 * which SQL Server requires to match (1757).
 */
export function columnCollation(field: TDbFieldMeta): string | undefined {
  let source = field;
  while (source.fkTargetField) source = source.fkTargetField;
  return mssqlCollation(source);
}

/** Whether two collation names name the same collation (the server ignores their case). */
export function sameCollation(a: string, b: string | undefined): boolean {
  return b !== undefined && a.toLowerCase() === b.toLowerCase();
}

/**
 * The ` COLLATE <name>` clause of a column of type `sqlType`: none for a
 * non-text type. The declared collation ({@link columnCollation}), else
 * `live` — the collation of the column the statement restates: a field
 * without the annotation keeps the one its column has — else none (the
 * database's).
 */
export function mssqlCollateClause(field: TDbFieldMeta, sqlType: string, live?: string): string {
  if (!isTextType(sqlType)) return "";
  const collation = columnCollation(field) ?? live;
  return collation ? ` COLLATE ${collation}` : "";
}
