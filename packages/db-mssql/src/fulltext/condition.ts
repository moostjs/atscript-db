/**
 * A `$search` term as SQL Server `CONTAINS` search conditions. The adapter
 * writes the condition syntax itself: every token is quoted text, so no
 * user input reaches it (`AND`, `NOT`, `~`, parentheses stay words).
 */
import { DbError, searchTermGroups, searchTermPhrase } from "@atscript/db";

/** How the conditions of one search are built. */
export interface TContainsOptions {
  /** The group's `@db.index.fulltext.match`; "any" when unset. */
  mode: "all" | "any";
  /** Words become `FORMSOF(INFLECTIONAL, …)` (`languages.ts` `stems`). */
  stem: boolean;
  /**
   * Lower-cased stop words of the index's language under `STOPLIST =
   * SYSTEM`: "all" leaves out a group made only of them (SQL Server would
   * match no row at all). A word counts as stop words when each of its
   * runs of letters and digits is one.
   *
   * Limit: SQL Server's word breaker keeps some such words whole, as words
   * it indexes — in English `C#`, `C++`, `it's`, `I'm` (but not `F#`). "all"
   * leaves them out too, so the search also returns rows without them. Its
   * rules differ per word and language, and the one way to ask it
   * (`sys.dm_fts_parser`) needs sysadmin.
   */
  stopwords?: ReadonlySet<string>;
}

/** The conditions of one search, each bound as one `NVARCHAR(4000)` parameter. */
export interface TContainsConditions {
  /** "any": one condition; "all": one per group, each its own `CONTAINS`, AND-ed in SQL. */
  match: string[];
  /** Every kept alternative OR-ed: the `CONTAINSTABLE` relevance condition. */
  rank: string;
}

/** The longest condition SQL Server takes: an `NVARCHAR(4000)` parameter (`NVARCHAR(MAX)` is 4110). */
const MAX_CONDITION = 4000;

const HAS_WORD = /[\p{L}\p{N}]/u;
const WORD_RUN = /[\p{L}\p{N}]+/gu;

/** One rendered alternative, with the runs of letters or digits it holds (none for a prefix). */
interface TAlternative {
  sql: string;
  /** Lower-cased word runs; `undefined` for a prefix, which is never a stop word. */
  words?: string[];
}

const runsOf = (text: string): string[] => (text.match(WORD_RUN) ?? []).map((w) => w.toLowerCase());

/**
 * A token of `searchTermGroups` as a `CONTAINS` term, `undefined` when it
 * holds no letter or digit (SQL Server reads it as a noise word):
 * - a phrase `"green leaf"` → `"green leaf"`, as written;
 * - a prefix `leaf*` (or `leaf**`) → `"leaf*"`, never stemmed;
 * - a word → `"leaf"`, or `FORMSOF(INFLECTIONAL, "leaf")` with `stem`.
 *
 * A `"` inside a word is removed.
 */
function alternative(token: string, stem: boolean): TAlternative | undefined {
  const phrase = searchTermPhrase(token);
  if (phrase !== undefined) {
    return HAS_WORD.test(phrase) ? { sql: `"${phrase}"`, words: runsOf(phrase) } : undefined;
  }
  const word = token.replaceAll('"', "");
  if (!HAS_WORD.test(word)) return undefined;
  if (word.endsWith("*")) return { sql: `"${word.replace(/\*+$/, "")}*"` };
  const quoted = `"${word}"`;
  return { sql: stem ? `FORMSOF(INFLECTIONAL, ${quoted})` : quoted, words: runsOf(word) };
}

/**
 * The `CONTAINS` conditions of the search term `text`: the alternatives of a
 * group OR-ed; the groups AND-ed under "all" — one condition each, since one
 * `CONTAINS` over several columns needs every word in the same column — and
 * OR-ed into one condition under "any". `undefined` when no token is left:
 * the text matches no row.
 *
 * @throws `INVALID_QUERY` at `$search` when a condition is longer than
 *   SQL Server takes (4,000 characters)
 */
export function containsCondition(
  text: string,
  opts: TContainsOptions,
): TContainsConditions | undefined {
  const groups: string[][] = [];
  for (const tokens of searchTermGroups(text)) {
    const alternatives = tokens
      .map((token) => alternative(token, opts.stem))
      .filter((a): a is TAlternative => a !== undefined);
    if (alternatives.length === 0) continue;
    const stop = opts.stopwords;
    if (
      opts.mode === "all" &&
      stop &&
      alternatives.every((a) => a.words?.every((w) => stop.has(w)) === true)
    ) {
      continue;
    }
    groups.push(alternatives.map((a) => a.sql));
  }
  if (groups.length === 0) return undefined;
  const rank = groups.flat().join(" OR ");
  const match =
    opts.mode === "all"
      ? groups.map((g) => (g.length === 1 ? g[0]! : `(${g.join(" OR ")})`))
      : [rank];
  if (rank.length > MAX_CONDITION || match.some((c) => c.length > MAX_CONDITION)) {
    throw new DbError("INVALID_QUERY", [
      { path: "$search", message: "The search text is too long for SQL Server full-text search" },
    ]);
  }
  return { match, rank };
}
