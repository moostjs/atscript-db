import { invalidQuery } from "../db-error";
import type { TDbSnippetPart } from "../types";

/** The size of a `$snippet` that names none, in words. */
const SNIPPET_DEFAULT_SIZE = 20;

/** The largest `$snippet` size — what SQLite FTS5's `snippet()` takes. */
const SNIPPET_MAX_SIZE = 64;

/**
 * The marker an adapter asks its engine to put before each hit of an excerpt.
 * The three markers are Unicode noncharacters (U+FDD0–U+FDD2), which text
 * meant for people does not contain.
 */
export const SNIPPET_HIT_START = "﷐";

/** The marker an adapter asks its engine to put after each hit of an excerpt. */
export const SNIPPET_HIT_END = "﷑";

/** The marker at an end of an excerpt where it is cut from the text (SQLite's `snippet()` ellipsis). */
export const SNIPPET_CUT = "﷒";

/** What a cut excerpt starts / ends with. */
const ELLIPSIS = "…";

/** Sentence punctuation (and whitespace) an ellipsis replaces at a cut. */
const EDGE_PUNCTUATION_START = /^[\s.,;:!?]+/;
const EDGE_PUNCTUATION_END = /[\s.,;:!?]+$/;

/** Splits an excerpt at its hit markers, keeping them. */
const HIT_MARKERS = /([﷐﷑])/;

const SNIPPET_SHAPE =
  '$snippet names a text field of the search index, optionally with a size: "field" or "field:size"';

/**
 * A `$snippet` control parsed: the logical field and the size in words
 * (`"body"` → `{ field: "body", size: 20 }`, `"body:32"` → size 32).
 * @throws DbError `INVALID_QUERY` (path `$snippet`) for any other value, or a
 *   size that is not a whole number from 1 to 64.
 */
export function parseSnippet(raw: unknown): { field: string; size: number } {
  if (typeof raw !== "string" || raw === "") throw invalidQuery("$snippet", SNIPPET_SHAPE);
  const colon = raw.lastIndexOf(":");
  if (colon === -1) return { field: raw, size: SNIPPET_DEFAULT_SIZE };
  const field = raw.slice(0, colon);
  const text = raw.slice(colon + 1);
  const size = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!field) throw invalidQuery("$snippet", SNIPPET_SHAPE);
  if (!(size >= 1 && size <= SNIPPET_MAX_SIZE)) {
    throw invalidQuery(
      "$snippet",
      `$snippet size must be a whole number from 1 to ${SNIPPET_MAX_SIZE} (words)`,
    );
  }
  return { field, size };
}

/**
 * The parts of an adapter's excerpt: hits between {@link SNIPPET_HIT_START} /
 * {@link SNIPPET_HIT_END}, {@link SNIPPET_CUT} at an end where it is cut from
 * the text. The rule every `$snippet` follows:
 * - `[]` when the excerpt holds no hit (none at all, an empty or `null` field,
 *   or a row the search matched through another field);
 * - whitespace at either end is dropped;
 * - a cut excerpt BEGINS with a plain part starting with `…` (a part of its
 *   own when the excerpt starts at a hit) and / or ENDS with a plain part
 *   ending with `…` — the ellipsis touches the text, no space, and replaces
 *   sentence punctuation (`.,;:!?`) at the cut.
 */
export function snippetParts(excerpt: unknown): TDbSnippetPart[] {
  if (typeof excerpt !== "string" || !excerpt.includes(SNIPPET_HIT_START)) return [];
  const start = excerpt.startsWith(SNIPPET_CUT);
  const end = excerpt.endsWith(SNIPPET_CUT);
  const parts: TDbSnippetPart[] = [];
  let hit = false;
  for (const piece of excerpt.slice(start ? 1 : 0, end ? -1 : undefined).split(HIT_MARKERS)) {
    if (piece === SNIPPET_HIT_START) hit = true;
    else if (piece === SNIPPET_HIT_END) hit = false;
    else if (piece) parts.push(hit ? { text: piece, hit: true } : { text: piece });
  }
  const first = parts[0];
  if (first && !first.hit) first.text = first.text.trimStart();
  const last = parts.at(-1);
  if (last && !last.hit) last.text = last.text.trimEnd();
  const out = parts.filter((part) => part.text !== "");
  if (out.length === 0) return out;
  if (start) {
    if (out[0]!.hit) out.unshift({ text: ELLIPSIS });
    else out[0]!.text = ELLIPSIS + out[0]!.text.replace(EDGE_PUNCTUATION_START, "");
  }
  if (end) {
    if (out.at(-1)!.hit) out.push({ text: ELLIPSIS });
    else out.at(-1)!.text = out.at(-1)!.text.replace(EDGE_PUNCTUATION_END, "") + ELLIPSIS;
  }
  return out;
}

/**
 * An excerpt whose hits the engine marked, cut down to at most `size` words
 * (runs of non-whitespace): the window of `size` words holding the most hits
 * (the earliest on a tie), shifted to leave about as many words before its
 * hits as after them, and kept inside the text. Close to SQLite FTS5's
 * `snippet()`, which also prefers a window that starts at a sentence — so a
 * SQLite excerpt can start elsewhere than this window. Returned with
 * {@link SNIPPET_CUT} at each end where words were dropped, or where `cut`
 * says the excerpt already leaves text of the field out (a passage from inside
 * it). An excerpt of `size` words or fewer is kept whole; one without a hit is
 * returned as is (its parts are `[]`).
 */
export function clipSnippet(
  excerpt: string,
  size: number,
  cut: { start: boolean; end: boolean } = { start: false, end: false },
): string {
  if (!excerpt.includes(SNIPPET_HIT_START)) return excerpt;
  const tokens = excerpt.split(/(\s+)/);
  const words: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] && !/^\s/.test(tokens[i]!)) words.push(i);
  }
  let first = 0;
  let last = words.length - 1;
  let clipped = excerpt;
  if (words.length > size) {
    const hits: number[] = [];
    for (let w = 0; w < words.length; w++) {
      if (tokens[words[w]!]!.includes(SNIPPET_HIT_START)) hits.push(w);
    }
    // The densest run of hits a window can hold: hits[from..to], within `size` words.
    let best = { from: 0, to: 0 };
    for (let i = 0, j = 0; i < hits.length; i++) {
      j = Math.max(j, i);
      while (j + 1 < hits.length && hits[j + 1]! < hits[i]! + size) j++;
      if (j - i > best.to - best.from) best = { from: i, to: j };
    }
    const span = hits[best.to]! - hits[best.from]! + 1;
    first = hits[best.from]! - Math.floor((size - span) / 2);
    first = Math.max(0, Math.min(first, words.length - size));
    last = first + size - 1;
    clipped = tokens.slice(words[first], words[last]! + 1).join("");
    // A hit the window starts inside (an engine that marks a phrase as one hit).
    const before = tokens.slice(0, words[first]).join("");
    if (before.lastIndexOf(SNIPPET_HIT_START) > before.lastIndexOf(SNIPPET_HIT_END)) {
      clipped = SNIPPET_HIT_START + clipped;
    }
  }
  const start = cut.start || first > 0 ? SNIPPET_CUT : "";
  const end = cut.end || last < words.length - 1 ? SNIPPET_CUT : "";
  return start + clipped + end;
}
