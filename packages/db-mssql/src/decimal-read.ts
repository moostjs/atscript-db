import type { UniquSelect } from "@atscript/db";

import { qi } from "./dialect";

/** The decimal columns a read returns as exact text. */
export interface TDecimalReads {
  /** The SELECT-list items: `CONVERT(VARCHAR(48), "price") AS "__as_d0", …`. */
  extra: string;
  /** Each item's alias and the column it reads. */
  aliases: Array<[alias: string, column: string]>;
}

/** MONEY / SMALLMONEY (a `@db.mssql.type` override of a decimal). */
const MONEY_TYPE = /^(?:small)?money$/i;

/**
 * The exact text of decimal column `column` whose SQL Server type is
 * `sqlType`: `CONVERT(VARCHAR(48), "c")` prints a DECIMAL / NUMERIC at its
 * scale (`"12.50"`); a MONEY / SMALLMONEY takes style 2, all 4 of its
 * decimals (`"12.3456"`; the default style 0 rounds to 2).
 */
export function decimalTextSql(column: string, sqlType: string): string {
  const style = MONEY_TYPE.test(sqlType.trim()) ? ", 2" : "";
  return `CONVERT(VARCHAR(48), ${qi(column)}${style})`;
}

/**
 * The exact-text reads of a row read's decimal columns — every one of
 * `decimalColumns` (physical name → SQL Server type) without a projection,
 * else those it selects — or `undefined` when it reads none. The driver
 * reads a DECIMAL as a lossy JS number; {@link decimalTextSql} prints its
 * exact digits. The aliases are positional (`__as_d0`, …): never a table
 * column's name, so an ORDER BY still sorts the column by value.
 */
export function decimalReads(
  decimalColumns: ReadonlyMap<string, string>,
  select?: UniquSelect,
): TDecimalReads | undefined {
  if (decimalColumns.size === 0) return undefined;
  const selected = select?.asArray;
  const columns = selected?.length
    ? selected.filter((c) => decimalColumns.has(c))
    : [...decimalColumns.keys()];
  if (columns.length === 0) return undefined;
  const aliases = columns.map((column, i): [string, string] => [`__as_d${i}`, column]);
  const extra = aliases
    .map(
      ([alias, column]) => `${decimalTextSql(column, decimalColumns.get(column)!)} AS ${qi(alias)}`,
    )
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
