import { DbError } from "@atscript/db";

/**
 * Parses a regex value that may be a RegExp object, a `/pattern/flags` string,
 * or a raw pattern string. Returns the extracted pattern and flags.
 *
 * Handles the format produced by `@uniqu/url` where regex values
 * arrive as strings like `"/^Ali/i"` instead of raw patterns.
 */
export function parseRegexString(value: unknown): { pattern: string; flags: string } {
  if (value instanceof RegExp) {
    return { pattern: value.source, flags: value.flags };
  }
  const str = String(value);
  const match = str.match(/^\/(.+)\/([gimsuy]*)$/);
  if (match) {
    return { pattern: match[1]!, flags: match[2]! };
  }
  return { pattern: str, flags: "" };
}

/** Options of {@link likeEscape} and {@link regexToLike}. */
export interface TLikeOptions {
  /** Also escape `[` — a character class in T-SQL's LIKE. */
  brackets?: boolean;
}

/**
 * Regex characters whose backslash form means "literal char". The walker emits
 * the unescaped char (with re-escaping for SQL LIKE wildcards). Anything outside
 * this set — `\d`, `\w`, `\s`, `\b`, etc. — is rejected as an unsupported feature.
 */
const REGEX_LITERAL_ESCAPES = new Set(".^$()[]{}|/+*?-\\");

/**
 * Unescaped regex metacharacters with no LIKE equivalent. Subset of
 * {@link REGEX_LITERAL_ESCAPES}: the same chars are rejected unescaped here
 * but accepted as literals when preceded by `\`.
 */
const REGEX_UNSUPPORTED = new Set("()[]{}|*+?");

/**
 * Escapes literal text for SQL LIKE under `ESCAPE '\'`. `%`, `_`, and `\`
 * are LIKE metachars and need a backslash prefix — and `[` with
 * `brackets`; everything else passes through.
 */
export function likeEscape(text: string, options?: TLikeOptions): string {
  return text.replace(options?.brackets ? /[%_\\[]/g : /[%_\\]/g, "\\$&");
}

/**
 * Translates a regex pattern into a LIKE pattern, to be matched with
 * `ESCAPE '\'`: `\%` and `\_` in the output denote literal `%` / `_`, `\\` a
 * literal backslash (and `\[` a literal `[` with `brackets`).
 *
 * Supported subset:
 * - anchors `^` and `$` (must appear at the very start / end of the pattern)
 * - `.` (any single char) and `.*` (any run of chars)
 * - escaped literals: `\.`, `\^`, `\$`, `\(`, `\)`, `\[`, `\]`, `\{`, `\}`,
 *   `\|`, `\/`, `\+`, `\*`, `\?`, `\-`, `\\`
 *
 * Throws `INVALID_QUERY` on character classes, alternation, groups, quantifiers other than `.*`,
 * and shorthand classes (`\d`, `\w`, `\s`, `\b`, …) — these would silently match
 * the wrong rows under a naive translation, and a Node-side fallback would break
 * pagination, ordering, and aggregation pushdown. {@link tryRegexToLike}
 * answers `undefined` instead.
 *
 * `^` and `$` outside the start/end of the pattern are treated as literal chars
 * (multiline anchors aren't supported).
 */
export function regexToLike(pattern: string, options?: TLikeOptions): string {
  const like = translateRegex(pattern, options);
  if (typeof like !== "string") {
    throw new DbError("INVALID_QUERY", [{ path: "", message: like.error }]);
  }
  return like;
}

/**
 * {@link regexToLike}, or `undefined` when the pattern has no LIKE form —
 * for an engine that matches such a pattern another way (a native regex).
 */
export function tryRegexToLike(pattern: string, options?: TLikeOptions): string | undefined {
  const like = translateRegex(pattern, options);
  return typeof like === "string" ? like : undefined;
}

/** The LIKE pattern of `pattern`, or why it has none. */
function translateRegex(pattern: string, options?: TLikeOptions): string | { error: string } {
  const hasStart = pattern.startsWith("^");
  const hasEnd = endsWithUnescapedDollar(pattern);
  const start = hasStart ? 1 : 0;
  const end = hasEnd ? pattern.length - 1 : pattern.length;

  let out = "";
  for (let i = start; i < end; i++) {
    const c = pattern[i]!;

    if (c === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) {
        return { error: `Trailing backslash in regex pattern: ${pattern}` };
      }
      if (!REGEX_LITERAL_ESCAPES.has(next)) {
        return {
          error: `Unsupported regex escape '\\${next}' in pattern '${pattern}' — only literal-meaning escapes are supported by the LIKE translation`,
        };
      }
      out += likeEscape(next, options);
      i++;
      continue;
    }

    if (c === ".") {
      if (pattern[i + 1] === "*") {
        out += "%";
        i++;
      } else {
        out += "_";
      }
      continue;
    }

    if (REGEX_UNSUPPORTED.has(c)) {
      return {
        error: `Unsupported regex feature '${c}' in pattern '${pattern}' — only anchors, '.', '.*', and escaped literals are supported by the LIKE translation`,
      };
    }

    out += likeEscape(c, options);
  }

  if (hasStart && hasEnd) return out;
  if (hasStart) return `${out}%`;
  if (hasEnd) return `%${out}`;
  return `%${out}%`;
}

/**
 * `$` at the end of the pattern is the end-anchor only if it is not preceded by
 * an odd number of backslashes (i.e. not escaped). `\$` and `\\\$` are literal,
 * `$` and `\\$` are anchors.
 */
function endsWithUnescapedDollar(s: string): boolean {
  const m = s.match(/(\\*)\$$/);
  return m !== null && m[1]!.length % 2 === 0;
}
