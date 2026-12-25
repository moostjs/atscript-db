/**
 * How a stored value crosses a type change, for `ALTER COLUMN`, the scratch
 * rebuild and the copy of a recreate. A conversion keeps every value or
 * fails: SQL Server itself refuses text that is no number, an overflow and a
 * text that does not fit (ANSI_WARNINGS), but it cuts a fraction going to an
 * integer, turns any number but 0 into 1 going to BIT, and keeps 6
 * significant digits of a float going to text. The first two are refused here
 * before the change (as PostgreSQL refuses them); the float goes through
 * {@link convertExpr}. Pure.
 */
import { mssqlStringLiteral, qi } from "../dialect";
import { isTextType } from "../type-mapper";

/** A float type: SQL Server's own conversion of one to text keeps 6 significant digits. */
const isFloatType = (type: string): boolean => /^(FLOAT|REAL)\b/i.test(type);

/** A type that holds fractions: a float, MONEY, a DECIMAL / NUMERIC with a scale. */
function holdsFractions(type: string): boolean {
  if (isFloatType(type) || /^(SMALL)?MONEY$/i.test(type)) return true;
  const scale = /^(?:DECIMAL|NUMERIC)\(\d+,(\d+)\)$/i.exec(type)?.[1];
  return scale !== undefined && Number(scale) > 0;
}

const isIntegerType = (type: string): boolean => /^(TINYINT|SMALLINT|INT|BIGINT)$/i.test(type);

const isNumericType = (type: string): boolean =>
  holdsFractions(type) || isIntegerType(type) || /^(DECIMAL|NUMERIC)\b/i.test(type);

/** Whether `ALTER COLUMN` would lose digits going from `fromType` to `toType` (FLOAT / REAL → text). */
export function isLossyConversion(fromType: string, toType: string): boolean {
  return isFloatType(fromType) && isTextType(toType);
}

/**
 * The value of `quotedCol` (of `fromType`) for a column of `toType`: from a
 * float to text the round-trip text — `FORMAT(c, 'R')` where it reads back
 * as the same number (`3.14159265358979`, `1E+21`), else all 17 significant
 * digits (9 for a REAL): `'R'` misses some values on the server's runtime —
 * else the column itself (the server converts it implicitly).
 */
export function convertExpr(quotedCol: string, fromType: string, toType: string): string {
  if (!isLossyConversion(fromType, toType)) return quotedCol;
  const real = /^REAL\b/i.test(fromType);
  const r = `FORMAT(${quotedCol}, 'R', 'en-US')`;
  const all = `FORMAT(${quotedCol}, '${real ? "G9" : "G17"}', 'en-US')`;
  return `CASE WHEN CAST(${r} AS ${real ? "REAL" : "FLOAT"}) = ${quotedCol} THEN ${r} ELSE ${all} END`;
}

/**
 * A statement that fails (THROW 50000) when `column` of `quotedTable` holds
 * a value the change from `fromType` to `toType` would alter: a fraction
 * going to an integer type, a number but 0 and 1 going to BIT (from text: a
 * numeric text). `undefined` when the server keeps every value or fails by
 * itself. Runs in the change's transaction, before it.
 */
export function conversionGuardSql(
  quotedTable: string,
  column: string,
  fromType: string,
  toType: string,
): string | undefined {
  const c = qi(column);
  let guard: [where: string, message: string] | undefined;
  if (isIntegerType(toType) && holdsFractions(fromType)) {
    guard = [
      `${c} <> ROUND(${c}, 0, 1)`,
      `Column "${column}" holds a value with a fraction, which ${toType.toUpperCase()} would cut. Round the values first, or keep a fractional type.`,
    ];
  } else if (/^BIT$/i.test(toType) && (isNumericType(fromType) || isTextType(fromType))) {
    guard = [
      isTextType(fromType) ? `TRY_CONVERT(FLOAT, ${c}) NOT IN (0, 1)` : `${c} NOT IN (0, 1)`,
      `Column "${column}" holds a number other than 0 and 1, which BIT would turn into 1. Change those values first, or keep a numeric type.`,
    ];
  }
  if (!guard) return undefined;
  return `IF EXISTS (SELECT 1 FROM ${quotedTable} WHERE ${guard[0]}) THROW 50000, ${mssqlStringLiteral(guard[1])}, 1`;
}
