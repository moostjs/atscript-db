import type { TDbFieldMeta, TDbForeignKey, TDbReferentialAction } from "@atscript/db";
import { DbError, canonicalLong, fkColumns, isFieldRef } from "@atscript/db";
import { TIME_ZONE_NAME_RE } from "@uniqu/core";
import type { AtscriptQueryNode, AtscriptQueryFieldRef } from "@atscript/db";

import { EMPTY_AND, EMPTY_OR, quotedJsonPathSegments } from "./dialect";

/** Formats a string value as a SQL literal with single-quote escaping. */
export function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * The value of a single-quoted SQL string literal (`'it''s'` → `it's`) — as
 * engines report a column default — or `undefined` when `literal` is not one.
 */
export function unquoteSqlStringLiteral(literal: string): string | undefined {
  if (literal.length < 2 || !literal.startsWith("'") || !literal.endsWith("'")) return undefined;
  return literal.slice(1, -1).replace(/''/g, "'");
}

/**
 * The SQL string literal of a `$`-rooted JSON path with every segment quoted
 * (`'$."a"."b"'`) — the path argument of SQLite's and MySQL's `json_extract` /
 * `json_type`; an empty path is the JSON root (`'$'`).
 *
 * @throws as {@link quotedJsonPathSegments}.
 */
export function jsonDollarPath(
  path: readonly string[],
  /** The dialect's string literal (`SqlDialect.stringLiteral`). */
  stringLiteral: (value: string) => string = sqlStringLiteral,
): string {
  return stringLiteral(["$", ...quotedJsonPathSegments(path)].join("."));
}

/**
 * A calendar bucket's time zone as an inlined SQL string literal (`'Europe/Berlin'`).
 *
 * The zone is already canonical (the core normalizer ran uniqu's
 * `checkTimeZone`); this re-asserts uniqu's `TIME_ZONE_NAME_RE` charset —
 * no quote, backslash or whitespace can reach the literal — as defense in
 * depth for dialects that inline it (bucket expressions are parameter-free).
 *
 * @throws DbError `INVALID_QUERY` for a name outside the charset.
 */
export function sqlTimeZoneLiteral(tz: string): string {
  if (!TIME_ZONE_NAME_RE.test(tz)) {
    throw new DbError("INVALID_QUERY", [{ path: "$select", message: `Unknown time zone "${tz}"` }]);
  }
  return `'${tz}'`;
}

/** Converts a JS value to a SQL-bindable parameter. Objects/arrays -> JSON, booleans -> 0/1. */
export function toSqlValue(value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  if (value === null) {
    return null;
  }
  if (value instanceof Uint8Array) {
    // Binary param (BLOB / geometry / vector) — pass through to the driver,
    // JSON.stringify would mangle it into '{"type":"Buffer",...}'.
    return value;
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  return value;
}

/**
 * A `long` column's value as a `bigint` — the toStorage of a
 * long on engines that bind it as an integer (MySQL writes it unquoted,
 * SQLite as an INTEGER): the canonical integer text the core hands the
 * adapter (writes, filter comparands). Anything else — an operator payload,
 * text that is no int64 (refused before it gets here) — passes through:
 * `BigInt("")` would silently be `0n`.
 */
export function longParam(value: unknown): unknown {
  return typeof value === "string" && canonicalLong(value) === value ? BigInt(value) : value;
}

/**
 * Whether a `number` column of a VIEW may read as engine text, so it needs
 * the `numericToNumber` read step. A column holding a table field's values
 * (`viewSourceField`: the column it reads, or the `min` / `max` over it)
 * reads as that field's column does — `readsText`, the adapter's test of
 * its mapped type; any other column (`count`, `sum`, `avg`, `@db.compute`:
 * the engine picks its type, an exact sum or average is NUMERIC / DECIMAL)
 * reads as text. A plain column over a DOUBLE / INTEGER gets no per-cell step.
 */
export function viewNumberReadsText(
  field: TDbFieldMeta,
  readsText: (source: TDbFieldMeta) => boolean,
): boolean {
  return !field.viewSourceField || readsText(field.viewSourceField);
}

/**
 * `FOREIGN KEY (…) REFERENCES <target> (…)[ ON DELETE …][ ON UPDATE …]` of a
 * foreign key over its physical columns ({@link fkColumns}); the target is
 * schema-qualified when it declares `@db.schema`. `quote` quotes one
 * identifier.
 */
export function foreignKeySql(quote: (name: string) => string, fk: TDbForeignKey): string {
  const { fields, targetFields } = fkColumns(fk);
  const target = fk.targetSchema
    ? `${quote(fk.targetSchema)}.${quote(fk.targetTable)}`
    : quote(fk.targetTable);
  let sql = `FOREIGN KEY (${fields.map(quote).join(", ")}) REFERENCES ${target} (${targetFields.map(quote).join(", ")})`;
  if (fk.onDelete) {
    sql += ` ON DELETE ${refActionToSql(fk.onDelete)}`;
  }
  if (fk.onUpdate) {
    sql += ` ON UPDATE ${refActionToSql(fk.onUpdate)}`;
  }
  return sql;
}

export function refActionToSql(action: TDbReferentialAction): string {
  switch (action) {
    case "cascade": {
      return "CASCADE";
    }
    case "restrict": {
      return "RESTRICT";
    }
    case "setNull": {
      return "SET NULL";
    }
    case "setDefault": {
      return "SET DEFAULT";
    }
    default: {
      return "NO ACTION";
    }
  }
}

/** Returns a safe SQL DEFAULT literal for a given design type. */
export function defaultValueForType(designType: string): string {
  switch (designType) {
    case "number":
    case "integer": {
      return "0";
    }
    case "boolean": {
      return "0";
    }
    case "decimal": {
      return "'0'";
    }
    case "long": {
      return "0";
    }
    default: {
      return "''";
    }
  }
}

/**
 * The SQL literal the rows of a table get in a required column without a
 * default: an empty list or object in a JSON column (an empty text is no JSON,
 * and no read of the row would succeed), else `forType` of its design type.
 */
export function emptyValueLiteral(
  field: Pick<TDbFieldMeta, "designType" | "storage" | "type">,
  forType: (designType: string) => string = defaultValueForType,
): string {
  if (field.storage !== "json") return forType(field.designType);
  const kind = field.type?.type.kind;
  return kind === "array" || kind === "tuple" ? "'[]'" : "'{}'";
}

/**
 * Whether `stored`, the default of a live NOT NULL column as the introspection reports it (no
 * quotes, a boolean as `0`), is the {@link emptyValueLiteral} an added required column was given.
 */
export function isFillValue(field: TDbFieldMeta, stored: string): boolean {
  if (field.optional || field.defaultValue?.kind === "value") return false;
  const literal = emptyValueLiteral(field);
  return stored === (unquoteSqlStringLiteral(literal) ?? literal);
}

/** A plain decimal literal (atscript's `decimal` text), sign split off. */
const DECIMAL_LITERAL_RE = /^([+-]?)(\d+(?:\.\d+)?)$/;

/**
 * Converts a stored default value string to a SQL DEFAULT literal,
 * respecting the field's designType. Booleans become 0/1, numbers stay unquoted,
 * decimals and longs are written verbatim as unquoted numeric literals (never
 * through a JS number; anything else is `0`), strings are
 * single-quote-escaped.
 */
export function defaultValueToSqlLiteral(
  designType: string,
  value: string,
  /** The dialect's string literal (`SqlDialect.stringLiteral`). */
  stringLiteral: (value: string) => string = sqlStringLiteral,
): string {
  switch (designType) {
    case "boolean": {
      return value === "true" || value === "1" ? "1" : "0";
    }
    case "number":
    case "integer": {
      const n = Number(value);
      return Number.isFinite(n) ? String(n) : "0";
    }
    case "decimal": {
      // Verbatim: a JS number would round digits past the 15th.
      const m = DECIMAL_LITERAL_RE.exec(value.trim());
      return m ? `${m[1] === "-" ? "-" : ""}${m[2]}` : "0";
    }
    case "long": {
      return canonicalLong(value) ?? "0";
    }
    default: {
      return stringLiteral(value);
    }
  }
}

export const queryOpToSql: Record<string, string> = {
  $eq: "=",
  $ne: "!=",
  $gt: ">",
  $gte: ">=",
  $lt: "<",
  $lte: "<=",
};

/** An inlined SQL literal for a view-predicate value (DDL — no parameters). */
function predicateLiteral(
  value: unknown,
  stringLiteral: (value: string) => string,
  booleanLiteral: ((value: boolean) => string) | undefined,
): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "string") {
    return stringLiteral(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Non-finite number ${value} in a view predicate`);
    }
    return String(value);
  }
  if (typeof value === "boolean") {
    if (booleanLiteral) return booleanLiteral(value);
    return value ? "true" : "false";
  }
  throw new Error(`Unsupported literal ${JSON.stringify(value)} in a view predicate`);
}

/**
 * Renders an AtscriptQueryNode tree to raw SQL (no parameters -- for DDL use only).
 *
 * Operators: `=`/`!=`/`<`/`<=`/`>`/`>=` (a `null` operand becomes `IS [NOT] NULL`),
 * `in` / `not in` (inlined literals; an empty `in` is `0=1`, an empty
 * `not in` `1=1`), `exists` → `IS NOT NULL`, `not exists` → `IS NULL`.
 *
 * @throws for `matches` (`$regex`) and any other operator — a view predicate
 *   that cannot be rendered fails at sync instead of rendering wrong SQL.
 */
export function queryNodeToSql(
  node: AtscriptQueryNode,
  resolveFieldRef: (ref: AtscriptQueryFieldRef) => string,
  /** The dialect's string literal (`SqlDialect.stringLiteral`). */
  stringLiteral: (value: string) => string = sqlStringLiteral,
  /** The dialect's boolean literal (`SqlDialect.booleanLiteral`); omitted: `true` / `false`. */
  booleanLiteral?: (value: boolean) => string,
): string {
  const child = (n: AtscriptQueryNode) =>
    queryNodeToSql(n, resolveFieldRef, stringLiteral, booleanLiteral);
  if ("$and" in node) {
    const children = (node as { $and: AtscriptQueryNode[] }).$and;
    if (children.length === 0) {
      return EMPTY_AND.sql;
    }
    return children.map(child).join(" AND ");
  }
  if ("$or" in node) {
    const children = (node as { $or: AtscriptQueryNode[] }).$or;
    if (children.length === 0) {
      return EMPTY_OR.sql;
    }
    return `(${children.map(child).join(" OR ")})`;
  }
  if ("$not" in node) {
    return `NOT (${child((node as { $not: AtscriptQueryNode }).$not)})`;
  }

  // Comparison
  const comp = node as { left: AtscriptQueryFieldRef; op: string; right?: unknown };
  const leftSql = resolveFieldRef(comp.left);

  switch (comp.op) {
    case "$exists": {
      return comp.right === false ? `${leftSql} IS NULL` : `${leftSql} IS NOT NULL`;
    }
    case "$in":
    case "$nin": {
      const values = Array.isArray(comp.right) ? comp.right : [comp.right];
      if (values.length === 0) {
        return comp.op === "$in" ? EMPTY_OR.sql : EMPTY_AND.sql;
      }
      const list = values.map((v) => predicateLiteral(v, stringLiteral, booleanLiteral)).join(", ");
      return `${leftSql} ${comp.op === "$in" ? "IN" : "NOT IN"} (${list})`;
    }
    case "$regex": {
      throw new Error("matches is not supported in view predicates");
    }
    default:
  }

  const sqlOp = queryOpToSql[comp.op];
  if (!sqlOp) {
    throw new Error(`Operator "${comp.op}" is not supported in view predicates`);
  }

  // Field-to-field comparison
  if (isFieldRef(comp.right)) {
    return `${leftSql} ${sqlOp} ${resolveFieldRef(comp.right)}`;
  }

  // Value comparison
  if (comp.right === null || comp.right === undefined) {
    return comp.op === "$ne" ? `${leftSql} IS NOT NULL` : `${leftSql} IS NULL`;
  }
  return `${leftSql} ${sqlOp} ${predicateLiteral(comp.right, stringLiteral, booleanLiteral)}`;
}
