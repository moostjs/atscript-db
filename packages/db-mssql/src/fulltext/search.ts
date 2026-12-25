/**
 * A text search over SQL Server's full-text index: the predicate (the
 * filter AND the `CONTAINS` conditions OR-ed with the integer arms), the
 * relevance source (`CONTAINSTABLE` joined on the key) and the order.
 */
import { DbError, splitFulltextFields } from "@atscript/db";
import type { DbControls, TDbIndex } from "@atscript/db";
import { EMPTY_AND, integerSearchArms, orFragment, searchRankOrder } from "@atscript/db-sql-tools";
import type { TSqlFragment } from "@atscript/db-sql-tools";

import { mssqlDialect } from "../dialect";
import { errorNumber } from "../driver/driver-error";
import { qi, quoteTableName } from "../quote";
import { containsCondition } from "./condition";
import { stems } from "./languages";

/** The columns the relevance join adds to a page read without `$select`; removed from its rows. */
export const RANK_COLUMNS = ["__as_key", "__as_rank"] as const;

const RANK = `${qi("__as_ft")}.${qi("__as_rank")}`;

/** What a search reads with. */
export interface TFullTextSearch {
  /** The filter AND (the `CONTAINS` conditions OR the integer arms), over the table not aliased. */
  where: TSqlFragment;
  /** `"t" LEFT JOIN (SELECT … FROM CONTAINSTABLE(…)) AS "__as_ft" ON …`, when the page is ranked. */
  rankedFrom?: TSqlFragment;
  /** The ORDER BY without `$sort`: integer-arm rows first, then relevance, then the key (the key alone unranked). */
  order: TSqlFragment;
}

export interface TFullTextSearchInput {
  /** The table (`resolveTableName()`), quoted here. */
  table: string;
  index: TDbIndex;
  text: string;
  /** The read's filter, as the adapter renders it (decimal casts). */
  filter: TSqlFragment;
  controls: DbControls;
  /** The primary key's one column: the full-text key. */
  pkCol: string;
  /** The `LANGUAGE` of every `CONTAINS` / `CONTAINSTABLE`; words are stemmed under it (`stems`). */
  lcid: number;
  /** The language's stop words, for "all" under `STOPLIST = SYSTEM`. */
  stopwords?: ReadonlySet<string>;
  /** The placeholder of an integer arm's bound (the filter visitor's). */
  placeholder?: (field: string, value: unknown) => string;
}

/**
 * The search of `input.text` over `input.index`: each `CONTAINS` condition
 * (`condition.ts`) its own predicate over the index's text members, OR-ed
 * with the integer arms; neither matches nothing. The page is ranked —
 * joined to `CONTAINSTABLE` on the key — when the text gives a condition,
 * the read has no `$sort` and `$rank` is not `false`. The join's columns are
 * renamed (`__as_key`, `__as_rank`): a table column named `key` or `rank`
 * stays unambiguous; a row only an arm matched has no rank and sorts after.
 */
export function fullTextSearch(input: TFullTextSearchInput): TFullTextSearch {
  const { text: members, integer } = splitFulltextFields(input.index);
  const arms = integerSearchArms(integer, input.text, qi, input.placeholder);
  const conditions =
    members.length > 0
      ? containsCondition(input.text, {
          mode: input.index.match ?? "any",
          stem: stems(input.index, input.lcid),
          stopwords: input.stopwords,
        })
      : undefined;
  const columns = `(${members.map((f) => qi(f.name)).join(", ")})`;
  const language = `LANGUAGE ${input.lcid}`;

  const parts: string[] = [];
  const params: unknown[] = [];
  if (conditions) {
    const each = conditions.match.map(() => `CONTAINS(${columns}, ?, ${language})`);
    parts.push(each.length === 1 ? each[0]! : `(${each.join(" AND ")})`);
    params.push(...conditions.match);
  }
  for (const arm of arms) {
    parts.push(arm.sql);
    params.push(...arm.params);
  }
  const search = orFragment(parts, params);
  const filter = input.filter;
  const where =
    filter.sql === EMPTY_AND.sql
      ? search
      : { sql: `${filter.sql} AND ${search.sql}`, params: [...filter.params, ...search.params] };

  const sorted = Object.keys(input.controls.$sort ?? {}).length > 0;
  const ranked = conditions !== undefined && !sorted && input.controls.$rank !== false;
  const order = searchRankOrder(mssqlDialect, {
    integerArms: arms,
    textRank: ranked ? { sql: `${RANK} DESC`, params: [] } : undefined,
    pkColumns: [input.pkCol],
  });
  if (!ranked) return { where, order };

  const table = quoteTableName(input.table);
  // a column is qualified by the table's own name (its schema is not part of it)
  const exposed = qi(input.table.slice(input.table.indexOf(".") + 1));
  const rankedFrom = {
    sql:
      `${table} LEFT JOIN (SELECT ${qi("KEY")} AS ${qi("__as_key")}, ${qi("RANK")} AS ${qi("__as_rank")} ` +
      `FROM CONTAINSTABLE(${table}, ${columns}, ?, ${language})) AS ${qi("__as_ft")} ` +
      `ON ${qi("__as_ft")}.${qi("__as_key")} = ${exposed}.${qi(input.pkCol)}`,
    params: [conditions.rank],
  };
  return { where, rankedFrom, order };
}

/**
 * The `DbError` (at `$search`) of a full-text error, else `undefined`:
 * 7601 — the table or a column has no full-text index (before schema sync,
 * or while a structural step rebuilds it); 7609 — Full-Text Search is not
 * installed.
 */
export function fullTextError(error: unknown, table: string): DbError | undefined {
  switch (errorNumber(error)) {
    case 7601: {
      return new DbError("NOT_SUPPORTED", [
        {
          path: "$search",
          message: `The full-text index of "${table}" is missing — run schema sync`,
          details: (error as Error).message,
        },
      ]);
    }
    case 7609: {
      return fullTextNotInstalled();
    }
    default: {
      return undefined;
    }
  }
}

/** `NOT_SUPPORTED` at `$search`: the server has no Full-Text Search. */
export function fullTextNotInstalled(): DbError {
  return new DbError("NOT_SUPPORTED", [
    { path: "$search", message: "Full-Text Search is not installed on this SQL Server" },
  ]);
}
