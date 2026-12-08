import type { TDbIndex, TDbIndexField, TDbIntegerRange } from "../types";

/** A token of a `$search` term — a `"quoted phrase"` or a run of other non-space characters — or a `|`. */
const SEARCH_TOKEN = /"[^"]*"|\||[^\s|]+/g;

/**
 * The groups of a `$search` term: the raw tokens of each group, in order —
 * the one parser of the term grammar; adapters render each token themselves.
 *
 * - A token is a `"quoted phrase"` or a run of non-space characters (a word,
 *   with a trailing `*` where the engine reads prefixes). A phrase keeps its
 *   quotes ({@link searchTermPhrase}); a `"` opens one only where a token
 *   starts and only when a `"` closes it, else it is a character of its word.
 * - `|` between two tokens joins them into one group of alternatives, with or
 *   without spaces around it (`a|b` = `a | b`). A `|` inside a phrase is text.
 * - A token not joined by `|` is a group of one, so a term without `|` gives
 *   one group per token: the tokens the engines read without the grammar.
 * - Empty alternatives (`a|`, `|a`, `a||b`, a lone `|`) are dropped; a term
 *   with no token has no group.
 *
 * Groups combine by the index's match mode, as words do (AND under `"all"`,
 * OR under `"any"`); the alternatives of a group are OR-ed.
 *
 * @example searchTermGroups("кашел*|кашл* сух*") // [["кашел*", "кашл*"], ["сух*"]]
 */
export function searchTermGroups(text: string): string[][] {
  const groups: string[][] = [];
  let joined = false;
  for (const [token] of text.matchAll(SEARCH_TOKEN)) {
    if (token === "|") {
      joined = true;
      continue;
    }
    const last = groups.at(-1);
    if (joined && last) last.push(token);
    else groups.push([token]);
    joined = false;
  }
  return groups;
}

/**
 * The text inside a phrase token of {@link searchTermGroups} (`"dry cough"`
 * → `dry cough`); `undefined` for a word.
 */
export function searchTermPhrase(token: string): string | undefined {
  return token.length > 1 && token.startsWith('"') && token.endsWith('"')
    ? token.slice(1, -1)
    : undefined;
}

/**
 * The term for an engine that ORs its words and reads the term itself: every
 * `|` of the grammar ({@link searchTermGroups}) becomes a space, so each
 * alternative is a word of its own. A `|` inside a phrase stays; a term
 * without `|` is returned unchanged.
 */
export function searchTermFlat(text: string): string {
  return text.replace(SEARCH_TOKEN, (token) => (token === "|" ? " " : token));
}

/**
 * Internal filter operator: a regular expression over the
 * DECIMAL TEXT of an integer column. The core rewrites a caller's `$regex`
 * (or bare `RegExp`) on an integer field into it at translation time;
 * callers can never send it (the filter value guard refuses it).
 */
export const INTEGER_REGEX_OP = "$integerRegex";

const INTEGER_TERM_RE = /^-?(?:0|[1-9][0-9]*)$/;

/**
 * The whole number a `$search` term denotes, or `undefined`.
 * The trimmed term must be a plain integer literal — ASCII digits with an
 * optional leading `-`, no `+`, no leading zeros (except `0` itself), no
 * `-0`, no separators / decimals / exponent — within the safe-integer range.
 * Only the whole term counts (`"invoice 2946"` has no number).
 */
export function searchTermInteger(term: string): number | undefined {
  const t = term.trim();
  if (!INTEGER_TERM_RE.test(t) || t === "-0") return undefined;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * The inclusive ranges of integers a `$search` term matches on an integer
 * member — the one source of the integer arms of the fulltext adapters and
 * of the `@db.column.searchable` fallback. The term must be a whole number
 * ({@link searchTermInteger}); empty when it matches no value of the member.
 *
 * - **Without `prefix`** (exact number): the one range `[n, n]`.
 * - **With `prefix`** (`@db.column.searchable 'prefix'`, the field's value
 *   bounds): the values whose decimal text starts with the term. A term `t`
 *   covers `[t·10^k, (t+1)·10^k − 1]` for k = 0, 1, …, each cut to the
 *   bounds (clamped to 0 … `Number.MAX_SAFE_INTEGER`; an empty range is
 *   dropped), until `t·10^k` passes the upper bound — a fixed-width band
 *   (`@expect.min 10000`, `@expect.max 39999`) leaves one range. `"0"` is
 *   the value 0 only; a negative term matches nothing.
 */
export function searchTermIntegerRanges(term: string, prefix?: TDbIntegerRange): TDbIntegerRange[] {
  const n = searchTermInteger(term);
  if (n === undefined) return [];
  if (!prefix) return [{ min: n, max: n }];
  if (n < 0) return [];
  const lo = Math.max(0, Math.ceil(prefix.min));
  const hi = Math.min(Math.floor(prefix.max), Number.MAX_SAFE_INTEGER);
  // `0·10^k` never passes the bound: "0" denotes the value 0 alone.
  if (n === 0) return lo === 0 && hi >= 0 ? [{ min: 0, max: 0 }] : [];
  const ranges: TDbIntegerRange[] = [];
  for (let scale = 1; n * scale <= hi; scale *= 10) {
    const min = Math.max(n * scale, lo);
    const max = Math.min((n + 1) * scale - 1, hi);
    if (min <= max) ranges.push({ min, max });
  }
  return ranges;
}

/**
 * Splits a fulltext index into the members that belong to the physical text
 * index and the integer members matched by number ({@link searchTermIntegerRanges}).
 */
export function splitFulltextFields(index: Pick<TDbIndex, "fields">): {
  text: TDbIndexField[];
  integer: TDbIndexField[];
} {
  const text: TDbIndexField[] = [];
  const integer: TDbIndexField[] = [];
  for (const f of index.fields) (f.integer ? integer : text).push(f);
  return { text, integer };
}

/**
 * `/meta` description of a fulltext index: the adapter's text-index label over
 * the text members, then the integer members — `exact number on <name>`, or
 * `number prefix on <name>` for a member with {@link TDbIndexField.prefix}.
 */
export function describeFulltext(
  index: Pick<TDbIndex, "fields">,
  textLabel: (names: string) => string,
): string {
  const { text, integer } = splitFulltextFields(index);
  const base = text.length > 0 ? textLabel(text.map((f) => f.name).join(", ")) : "";
  const numbers = integer
    .map((f) => `${f.prefix ? "number prefix" : "exact number"} on ${f.name}`)
    .join(" + ");
  return [base, numbers].filter(Boolean).join(" + ");
}

/**
 * The fulltext index that answers a search naming none: the
 * first one with at least one TEXT member, else the first one (an index of
 * integer members only answers number terms).
 */
export function defaultFulltextIndex<T extends Pick<TDbIndex, "fields">>(
  indexes: readonly T[],
): T | undefined {
  return indexes.find((i) => splitFulltextFields(i).text.length > 0) ?? indexes[0];
}

/**
 * The fulltext index a search names: the one DECLARED with
 * that name (`@db.index.fulltext 'name'`), else the one whose internal key
 * (`atscript__fulltext__<name>`) it is — a deprecated alias kept for callers
 * that copied the key from an older `getSearchIndexes()`. `undefined` when
 * none matches; a search naming no index uses {@link defaultFulltextIndex}.
 */
export function resolveFulltextIndex<T extends Pick<TDbIndex, "name" | "key">>(
  indexes: readonly T[],
  indexName: string,
): T | undefined {
  return indexes.find((i) => i.name === indexName) ?? indexes.find((i) => i.key === indexName);
}

/**
 * The search index a read names, among `indexes` as `getSearchIndexes()` lists
 * them (of one type): the one of that name, else the one listing it as an
 * alias; with no name, the default one — the one flagged `isDefault`, else the
 * one named `DEFAULT` (document adapters alias their default there), else the
 * first.
 */
export function findSearchIndex<
  T extends { name: string; aliases?: readonly string[]; isDefault?: boolean },
>(indexes: readonly T[], name: string | undefined): T | undefined {
  if (name) {
    return (
      indexes.find((i) => i.name === name) ??
      indexes.find((i) => i.aliases?.includes(name) === true)
    );
  }
  return (
    indexes.find((i) => i.isDefault) ?? indexes.find((i) => i.name === "DEFAULT") ?? indexes[0]
  );
}
