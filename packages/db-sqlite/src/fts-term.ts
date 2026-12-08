import { DB_FULLTEXT_LANGUAGES, searchTermGroups, searchTermPhrase } from "@atscript/db";

import type { SqliteAdapterOptions } from "./tx-gate";

const BAREWORD = /^[\p{L}\p{N}_]+$/u;
const KEYWORD = /^(?:AND|OR|NOT|NEAR)$/i;

/**
 * Turns a user's `$search` text into a safe FTS5 MATCH expression. FTS5
 * reads the raw text as a query language — `-2946`, `a AND`,
 * `title:x`, `(`, a stray `"` — and throws a syntax error on most of it.
 * Every token of the term ({@link searchTermGroups}) is therefore quoted
 * (plain words are already safe barewords) so no user text can raise one:
 *
 * - a `"quoted phrase"` stays a phrase (words in order);
 * - a bare word stays a word, and a trailing `*` keeps its prefix meaning
 *   (`quok*` finds `quokka`);
 * - a group of alternatives (`a|b`) becomes `(a OR b)`;
 * - groups are AND-ed, as words are without `|` — OR-ed when `match` is
 *   `"any"` (`@db.index.fulltext.match`). Under AND the words alone stay
 *   one space-joined run (FTS5's implicit AND), AND-ed with each group
 *   (`x w AND (y OR z)`), as FTS5 reads no implicit AND next to parentheses;
 * - everything else — `AND` / `OR` / `NOT`, `-`, `+`, `^`, `NEAR(…)`,
 *   `column:`, parentheses — is plain text (the tokenizer drops punctuation).
 *
 * A token the index's `tokenizer` (its FTS5 `tokenize` option) reduces to
 * nothing is an empty phrase: FTS5 drops it from an implicit-AND run, but
 * under an explicit `AND` it matches no row. A term with `|` therefore
 * leaves such tokens out ({@link tokenizes}): a run or a group of them
 * disappears.
 *
 * `bm25()`, `snippet()` and `highlight()` read this same expression.
 *
 * Quoted strings never contain a `"`: an inner `"` is doubled (FTS5 escape).
 *
 * @example quoteFtsTerm("кашел*|кашл* — сух*") // "сух* AND (кашел* OR кашл*)"
 */
export function quoteFtsTerm(text: string, match?: "all" | "any", tokenizer?: string): string {
  const groups = searchTermGroups(text);
  const trigram = tokenizer?.split(" ").includes("trigram") ?? false;
  // A term without `|` keeps every token.
  const grouped = groups.some((group) => group.length > 1);
  const parts = groups.flatMap((group) => {
    const alternatives = group
      .filter((token) => !grouped || tokenizes(token, trigram))
      .map(quoteFtsToken)
      .filter((t) => t !== undefined);
    return alternatives.length > 1 ? [`(${alternatives.join(" OR ")})`] : alternatives;
  });
  // Nothing searchable (`*`, `""`): an empty phrase matches no row — never a syntax error.
  if (parts.length === 0) return '""';
  if (match === "any") return parts.join(" OR ");
  // A token never starts with `(`: only a group does.
  const run = parts.filter((part) => !part.startsWith("(")).join(" ");
  return [run, ...parts.filter((part) => part.startsWith("("))].filter(Boolean).join(" AND ");
}

/**
 * Whether the index's tokenizer reads anything in a token: a letter or digit
 * for the word tokenizers (`unicode61`, `porter`, … drop punctuation, symbols
 * and emoji), 3 characters for `trigram` (it reads every character, but has
 * no trigram in fewer).
 */
function tokenizes(token: string, trigram: boolean): boolean {
  const text = searchTermPhrase(token) ?? token.replace(/\*+$/, "");
  return trigram ? [...text].length >= 3 : /[\p{L}\p{N}]/u.test(text);
}

/**
 * One token of a `$search` term as an FTS5 phrase: a phrase quoted, a word
 * bare when it is a plain bareword (quoted otherwise), its trailing `*` kept;
 * `undefined` for a token with nothing to match (`""`, `*`).
 */
function quoteFtsToken(token: string): string | undefined {
  const phrase = searchTermPhrase(token);
  if (phrase !== undefined) return phrase.trim() ? `"${phrase.replace(/"/g, '""')}"` : undefined;
  const core = token.replace(/\*+$/, "");
  if (!core) return undefined;
  // A plain word is already a valid FTS5 bareword (unless it is an operator keyword).
  const quoted =
    BAREWORD.test(core) && !KEYWORD.test(core) ? core : `"${core.replace(/"/g, '""')}"`;
  return core.length < token.length ? `${quoted}*` : quoted;
}

/** A tokenizer spec — words of letters, digits and `_`, separated by spaces (no quotes: it is inlined into DDL). */
const TOKENIZER_SPEC = /^[A-Za-z0-9_]+(?: +[A-Za-z0-9_]+)*$/;

/**
 * Checks `ftsTokenizers`: every key a `@db.index.fulltext.language`
 * value, every tokenizer a plain spec (it is inlined into `CREATE VIRTUAL TABLE`).
 * Throws on the first bad entry.
 */
export function validateFtsTokenizers(tokenizers: SqliteAdapterOptions["ftsTokenizers"]): void {
  for (const [language, tokenizer] of Object.entries(tokenizers ?? {})) {
    if (tokenizer === undefined) continue;
    if (!(DB_FULLTEXT_LANGUAGES as readonly string[]).includes(language)) {
      throw new Error(
        `[sqlite] ftsTokenizers: "${language}" is not a @db.index.fulltext.language value`,
      );
    }
    if (typeof tokenizer !== "string" || !TOKENIZER_SPEC.test(tokenizer)) {
      throw new Error(
        `[sqlite] ftsTokenizers.${language}: ${JSON.stringify(tokenizer)} is not a tokenizer spec — use words of letters, digits and "_" separated by spaces (e.g. "snowball russian unicode61")`,
      );
    }
  }
}

/** FTS5's limits on the `prefix` option: lengths 1–999, at most 31 prefix indexes. */
const FTS_PREFIX_MAX_LENGTH = 999;
const FTS_PREFIX_MAX_COUNT = 31;

/**
 * Checks `ftsPrefix` and returns its canonical FTS5 `prefix`
 * value — the distinct lengths ascending, space-separated (`"2 3"`) — or
 * `undefined` when unset or empty. Throws on anything but integers 1–999
 * (at most 31 distinct).
 */
export function ftsPrefixSpec(prefix: SqliteAdapterOptions["ftsPrefix"]): string | undefined {
  if (prefix === undefined) return undefined;
  if (!Array.isArray(prefix)) {
    throw new Error(
      `[sqlite] ftsPrefix: ${JSON.stringify(prefix)} is not an array of prefix lengths`,
    );
  }
  for (const length of prefix) {
    if (!Number.isInteger(length) || length < 1 || length > FTS_PREFIX_MAX_LENGTH) {
      throw new Error(
        `[sqlite] ftsPrefix: ${JSON.stringify(length)} is not a prefix length — use integers from 1 to ${FTS_PREFIX_MAX_LENGTH}`,
      );
    }
  }
  const lengths = [...new Set(prefix)].toSorted((a, b) => a - b);
  if (lengths.length > FTS_PREFIX_MAX_COUNT) {
    throw new Error(
      `[sqlite] ftsPrefix: ${lengths.length} prefix lengths — FTS5 allows at most ${FTS_PREFIX_MAX_COUNT}`,
    );
  }
  return lengths.length > 0 ? lengths.join(" ") : undefined;
}

/** Whether an FTS5 table's `CREATE` statement has exactly the prefix indexes `spec` ({@link ftsPrefixSpec}) asks for. */
export function ftsPrefixMatch(createSql: string, spec: string | undefined): boolean {
  const live = /\bprefix\s*=\s*'([^']*)'/i.exec(createSql)?.[1];
  const lengths = live
    ?.split(/[\s,]+/)
    .filter(Boolean)
    .map(Number)
    .toSorted((a, b) => a - b);
  return (lengths && lengths.length > 0 ? lengths.join(" ") : undefined) === spec;
}

/**
 * The FTS5 `tokenize` option of a fulltext index: `configured` — the
 * `ftsTokenizers` entry of its `@db.index.fulltext.language`
 * — else `english` adds the Porter stemmer; every other
 * language — FTS5 ships no other stemmer — and no language keep FTS5's
 * default `unicode61` (`undefined`: no `tokenize` clause).
 */
export function ftsTokenizer(
  index: { language?: string },
  configured?: string,
): string | undefined {
  return configured ?? (index.language === "english" ? "porter unicode61" : undefined);
}

/** Whether an FTS5 table's `CREATE` statement has the tokenizer the index's language asks for. */
export function ftsTokenizerMatch(
  createSql: string,
  index: { language?: string },
  configured?: string,
): boolean {
  return /tokenize\s*=\s*'([^']*)'/i.exec(createSql)?.[1] === ftsTokenizer(index, configured);
}

/**
 * The sync warning for a language FTS5 cannot stem, `undefined` when it can,
 * none is set, or an `ftsTokenizers` entry (`configured`) covers it.
 */
export function ftsLanguageWarning(
  index: { name: string; language?: string },
  configured?: string,
): string | undefined {
  const { language } = index;
  if (language === undefined || language === "english" || language === "none") return undefined;
  if (configured !== undefined) return undefined;
  return `[sqlite] fulltext index "${index.name}": FTS5 has no ${language} stemmer — words are indexed unstemmed (unicode61); set the adapter's ftsTokenizers to use a stemming tokenizer`;
}
