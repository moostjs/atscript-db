import { describe, it, expect } from "vite-plus/test";

import { DbError } from "../db-error";
import {
  clipSnippet,
  parseSnippet,
  SNIPPET_CUT as C,
  SNIPPET_HIT_END as E,
  SNIPPET_HIT_START as S,
  snippetParts,
} from "../shared/snippet";

// The `$snippet` rules every adapter shares: the control's shape, the parts an
// engine-marked excerpt becomes, the ellipsis at a cut, and clipping to a size.

describe("parseSnippet", () => {
  it("reads a field, or a field and a size", () => {
    // protects: the control's two forms and the default size
    expect(parseSnippet("body")).toEqual({ field: "body", size: 20 });
    expect(parseSnippet("content.body:32")).toEqual({ field: "content.body", size: 32 });
    expect(parseSnippet("body:1")).toEqual({ field: "body", size: 1 });
    expect(parseSnippet("body:64")).toEqual({ field: "body", size: 64 });
  });

  it("refuses anything else with INVALID_QUERY at $snippet", () => {
    // protects: a coded refusal for a malformed control or an out-of-range size
    for (const raw of [
      "",
      ":3",
      "body:",
      "body:0",
      "body:65",
      "body:-1",
      "body:2.5",
      "body:x",
      5,
      {},
      null,
    ]) {
      let error: unknown;
      try {
        parseSnippet(raw);
      } catch (e) {
        error = e;
      }
      expect(error, JSON.stringify(raw)).toBeInstanceOf(DbError);
      expect((error as DbError).code).toBe("INVALID_QUERY");
      expect((error as DbError).errors[0]!.path).toBe("$snippet");
    }
  });
});

describe("snippetParts", () => {
  it("splits an engine-marked excerpt into text and hit parts", () => {
    // protects: the part shape
    expect(snippetParts(`A ${S}dry${E} ${S}cough${E} at night`)).toEqual([
      { text: "A " },
      { text: "dry", hit: true },
      { text: " " },
      { text: "cough", hit: true },
      { text: " at night" },
    ]);
  });

  it("an excerpt without a hit is []", () => {
    // protects: the no-hit rule
    expect(snippetParts(`${C}just words${C}`)).toEqual([]);
    expect(snippetParts(C)).toEqual([]);
    expect(snippetParts("")).toEqual([]);
    expect(snippetParts(null)).toEqual([]);
    expect(snippetParts(undefined)).toEqual([]);
  });

  it("drops whitespace at the ends", () => {
    // protects: engines pad the edges differently
    expect(snippetParts(`  Danger & ${S}cough${E}  `)).toEqual([
      { text: "Danger & " },
      { text: "cough", hit: true },
    ]);
  });

  it("a cut: … starts / ends the excerpt as plain text, replacing sentence punctuation", () => {
    // protects: one ellipsis rule for every engine
    expect(snippetParts(`${C}can last ${S}weeks${E}. Doctors recommend,${C}`)).toEqual([
      { text: "…can last " },
      { text: "weeks", hit: true },
      { text: ". Doctors recommend…" },
    ]);
    expect(snippetParts(`${C}${S}cough${E}${C}`)).toEqual([
      { text: "…" },
      { text: "cough", hit: true },
      { text: "…" },
    ]);
    expect(snippetParts(`${C}persistent ${S}cough${E} can`)).toEqual([
      { text: "…persistent " },
      { text: "cough", hit: true },
      { text: " can" },
    ]);
  });

  it("keeps stored markup as text", () => {
    // protects: no HTML handling — the parts are rendered as text
    expect(snippetParts(`<b>x</b> ${S}cough${E} <i>`)).toEqual([
      { text: "<b>x</b> " },
      { text: "cough", hit: true },
      { text: " <i>" },
    ]);
  });
});

describe("clipSnippet", () => {
  it("keeps an excerpt of `size` words or fewer whole", () => {
    // protects: no needless cut
    expect(clipSnippet(`a ${S}b${E} c`, 3)).toBe(`a ${S}b${E} c`);
  });

  it("centres the window on its hit", () => {
    // protects: context on both sides of a hit, as SQLite's snippet() gives it
    expect(clipSnippet(`a b ${S}c${E} d e f`, 3)).toBe(`${C}b ${S}c${E} d${C}`);
  });

  it("stays inside the text: a hit near either end gets `size` words", () => {
    // protects: a hit near the end still gets `size` words, a hit at the start is not cut there
    expect(clipSnippet(`a b c d ${S}e${E}`, 3)).toBe(`${C}c d ${S}e${E}`);
    expect(clipSnippet(`${S}a${E} b c d e`, 3)).toBe(`${S}a${E} b c${C}`);
  });

  it("takes the window holding the most hits, the earliest on a tie", () => {
    // protects: a multi-word search shows the words together where they occur together
    expect(clipSnippet(`${S}a${E} b c d e f g ${S}h${E} ${S}i${E} j`, 4)).toBe(
      `${C}g ${S}h${E} ${S}i${E} j`,
    );
    expect(clipSnippet(`${S}a${E} b c d e f g ${S}h${E} i j`, 3)).toBe(`${S}a${E} b c${C}`);
  });

  it("re-opens a hit the window starts inside", () => {
    // protects: an engine that marks a phrase as one hit keeps it a hit when the cut splits it
    const clipped = clipSnippet(`${S}a b c d e f${E} ${S}g${E} ${S}h${E}`, 3);
    expect(clipped).toBe(`${C}${S}f${E} ${S}g${E} ${S}h${E}`);
    expect(snippetParts(clipped)).toEqual([
      { text: "…" },
      { text: "f", hit: true },
      { text: " " },
      { text: "g", hit: true },
      { text: " " },
      { text: "h", hit: true },
    ]);
  });

  it("marks the cuts a passage from inside the text already has", () => {
    // protects: a highlighter passage (Atlas) cut where it leaves text of the field out
    expect(clipSnippet(`a ${S}b${E} c`, 3, { start: true, end: false })).toBe(`${C}a ${S}b${E} c`);
    expect(clipSnippet(`a b ${S}c${E} d e f`, 3, { start: false, end: true })).toBe(
      `${C}b ${S}c${E} d${C}`,
    );
  });

  it("an excerpt without a hit is returned as is", () => {
    // protects: no work for a field without a hit (its parts are [] anyway)
    expect(clipSnippet("a b c d", 2)).toBe("a b c d");
  });
});
