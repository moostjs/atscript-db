import type { UniquSelect } from "@atscript/db";

import { qi } from "./quote";

/** The exact columns (decimals, exact group keys) a read returns as text. */
export interface TDecimalReads {
  /** The SELECT-list items: `CONVERT(VARCHAR(48), "price") AS "__as_d0", …`. */
  extra: string;
  /** Each item's alias and the column it reads. */
  aliases: Array<[alias: string, column: string]>;
}

/** MONEY / SMALLMONEY (a `@db.mssql.type` override of a decimal). */
const MONEY_TYPE = /^(?:small)?money$/i;

/**
 * The exact text of the rendered value `expr` of SQL Server type `sqlType`:
 * `CONVERT(VARCHAR(48), x)` prints a DECIMAL / NUMERIC at its scale
 * (`"12.50"`) and a BIGINT in full; a MONEY / SMALLMONEY takes style 2, all
 * 4 of its decimals (`"12.3456"`; the default style 0 rounds to 2). Style 2
 * prints a DECIMAL and a BIGINT the same way, so an exact value of unknown
 * type (`sqlType` empty: a view's column, typed by its source) takes it too.
 */
export function exactTextSql(expr: string, sqlType = ""): string {
  const style = sqlType === "" || MONEY_TYPE.test(sqlType.trim()) ? ", 2" : "";
  return `CONVERT(VARCHAR(48), ${expr}${style})`;
}

/** The exact text of decimal column `column` whose SQL Server type is `sqlType` ({@link exactTextSql}). */
export function decimalTextSql(column: string, sqlType: string): string {
  return exactTextSql(qi(column), sqlType);
}

/**
 * The exact-text reads of a row read's decimal columns — every one of
 * `decimalColumns` (physical name → SQL Server type) without a projection,
 * else those it selects — or `undefined` when it reads none. The driver
 * reads a DECIMAL as a lossy JS number; {@link decimalTextSql} prints its
 * exact digits ({@link textReads}).
 */
export function decimalReads(
  decimalColumns: ReadonlyMap<string, string>,
  select?: UniquSelect,
): TDecimalReads | undefined {
  if (decimalColumns.size === 0) return undefined;
  const selected = select?.asArray;
  return textReads(selected?.length ? pickColumns(decimalColumns, selected) : decimalColumns);
}

/** The entries of `columns` (name → SQL Server type) that `names` lists, in that order. */
export function pickColumns(
  columns: ReadonlyMap<string, string>,
  names: readonly string[] = [],
): Map<string, string> {
  return new Map(
    names.filter((name) => columns.has(name)).map((name) => [name, columns.get(name)!]),
  );
}

/**
 * The exact-text reads of `columns` (name → SQL Server type, see
 * {@link decimalTextSql}), or `undefined` for none: the columns of a row
 * read ({@link decimalReads}), or a grouped read's exact group keys. The
 * aliases are positional (`__as_d0`, …): never a column's name, so an ORDER
 * BY still sorts the column by value.
 */
export function textReads(columns: ReadonlyMap<string, string>): TDecimalReads | undefined {
  if (columns.size === 0) return undefined;
  const aliases = [...columns.keys()].map((column, i): [string, string] => [`__as_d${i}`, column]);
  const extra = aliases
    .map(([alias, column]) => `${decimalTextSql(column, columns.get(column)!)} AS ${qi(alias)}`)
    .join(", ");
  return { extra, aliases };
}

/** `rows` with each decimal column set to its exact text, the extra columns removed (in place). */
export function restoreDecimals<R extends Record<string, unknown>>(
  rows: R[],
  reads: TDecimalReads | undefined,
): R[] {
  if (!reads) return rows;
  for (const row of rows) {
    const values = row as Record<string, unknown>;
    for (const [alias, column] of reads.aliases) {
      values[column] = values[alias];
      delete values[alias];
    }
  }
  return rows;
}
