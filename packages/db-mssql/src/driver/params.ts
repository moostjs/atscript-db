import { DbError } from "@atscript/db";
import { finalizeParams } from "@atscript/db-sql-tools";

/**
 * The most parameters one statement may bind: SQL Server's 2,100 minus the
 * two that `sp_executesql` takes itself (2,099 already fail with 8003).
 */
export const MSSQL_MAX_PARAMS = 2098;

/** The longest text an `NVARCHAR(4000)` parameter holds, in UTF-16 code units. */
const NVARCHAR_MAX_INLINE = 4000;

/** The node-mssql type a parameter is bound with (see {@link paramBinding}). */
export type TMssqlParamType =
  | "NVarChar"
  | "NVarCharMax"
  | "Int"
  | "BigInt"
  | "Float"
  | "Bit"
  | "DateTime2"
  | "VarBinaryMax";

/** One parameter as it is bound: its type and the value sent. */
export interface TMssqlParamBinding {
  type: TMssqlParamType;
  value: unknown;
}

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/**
 * The type a JS value is bound with. Every parameter gets an explicit type,
 * so a statement's plan does not depend on the length of a string, and a
 * `Date` is no legacy `datetime`:
 *
 * - `null` / `undefined` → `NVARCHAR(4000)` NULL (below every numeric type
 *   and BIT in type precedence, so a NULL never forces a conversion in a
 *   multi-row list);
 * - a string → `NVARCHAR(4000)`, or `NVARCHAR(MAX)` past 4,000 code units;
 * - a number → `INT` (an int32), `BIGINT` (another safe integer) or `FLOAT`;
 *   NaN and ±Infinity are refused (`INVALID_QUERY`);
 * - a bigint → `BIGINT`, or its text past the int64 range;
 * - a boolean → `BIT`;
 * - a `Date` → `DATETIME2(3)`;
 * - a `Uint8Array` / `Buffer` → `VARBINARY(MAX)`;
 * - any other object → its JSON text.
 */
export function paramBinding(value: unknown): TMssqlParamBinding {
  switch (typeof value) {
    case "string": {
      return text(value);
    }
    case "number": {
      if (!Number.isFinite(value)) {
        throw new DbError("INVALID_QUERY", [
          { path: "", message: `Invalid value: ${value} is not a finite number` },
        ]);
      }
      if (Number.isInteger(value)) {
        return { type: value >= INT32_MIN && value <= INT32_MAX ? "Int" : safeInt(value), value };
      }
      return { type: "Float", value };
    }
    case "bigint": {
      return value >= INT64_MIN && value <= INT64_MAX
        ? { type: "BigInt", value }
        : text(String(value));
    }
    case "boolean": {
      return { type: "Bit", value };
    }
    case "undefined": {
      return { type: "NVarChar", value: null };
    }
    default: {
      if (value === null) return { type: "NVarChar", value: null };
      if (value instanceof Date) return { type: "DateTime2", value };
      if (value instanceof Uint8Array) {
        return {
          type: "VarBinaryMax",
          value: Buffer.isBuffer(value)
            ? value
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength),
        };
      }
      return text(JSON.stringify(value));
    }
  }
}

function text(value: string): TMssqlParamBinding {
  return { type: value.length > NVARCHAR_MAX_INLINE ? "NVarCharMax" : "NVarChar", value };
}

/** A whole number outside int32: `BIGINT` while it is safe, else `FLOAT` (it is a double already). */
function safeInt(value: number): TMssqlParamType {
  return Number.isSafeInteger(value) ? "BigInt" : "Float";
}

/** The node-mssql data types {@link bindParams} binds with (the `mssql` module's exports). */
export interface TMssqlTypes {
  readonly MAX: number;
  NVarChar(length: number): unknown;
  VarBinary(length: number): unknown;
  DateTime2(scale: number): unknown;
  readonly Int: unknown;
  readonly BigInt: unknown;
  readonly Float: unknown;
  readonly Bit: unknown;
}

/** The part of a node-mssql `Request` that takes parameters. */
export interface TMssqlParamTarget {
  input(name: string, type: unknown, value: unknown): unknown;
}

/** Binds `params` to `request` as `@p1`, `@p2`, …, each with its {@link paramBinding} type. */
export function bindParams(
  request: TMssqlParamTarget,
  types: TMssqlTypes,
  params: readonly unknown[],
): void {
  for (let i = 0; i < params.length; i++) {
    const { type, value } = paramBinding(params[i]);
    request.input(`p${i + 1}`, sqlType(types, type), value);
  }
}

function sqlType(types: TMssqlTypes, type: TMssqlParamType): unknown {
  switch (type) {
    case "NVarChar": {
      return types.NVarChar(NVARCHAR_MAX_INLINE);
    }
    case "NVarCharMax": {
      return types.NVarChar(types.MAX);
    }
    case "DateTime2": {
      return types.DateTime2(3);
    }
    case "VarBinaryMax": {
      return types.VarBinary(types.MAX);
    }
    default: {
      return types[type];
    }
  }
}

/**
 * `sql` with its `?` placeholders numbered `@p1`, `@p2`, … — a `?` inside an
 * `N'…'` literal, a `"…"` identifier or a comment is left alone.
 *
 * @throws when the number of placeholders differs from `params.length` (a
 *   bug in the statement's builder)
 */
export function numberPlaceholders(sql: string, params: readonly unknown[]): string {
  let count = 0;
  const paramPlaceholder = (index: number): string => {
    count = index;
    return `@p${index}`;
  };
  const numbered = finalizeParams({ paramPlaceholder }, { sql, params: [] }).sql;
  if (count !== params.length) {
    throw new Error(
      `SQL Server statement has ${count} placeholder(s) but ${params.length} param(s): ${sql}`,
    );
  }
  return numbered;
}
