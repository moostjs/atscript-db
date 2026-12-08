import { describe, it, expect } from "vite-plus/test";

import { searchTermFlat, searchTermGroups, searchTermPhrase } from "../index";

// The `$search` term grammar: `|` joins tokens into groups of alternatives.
// One parser in core; every adapter renders the tokens it returns.

/** Every string of `length` characters over `alphabet`. */
function* strings(alphabet: string[], length: number): Generator<string> {
  if (length === 0) {
    yield "";
    return;
  }
  for (const head of strings(alphabet, length - 1)) {
    for (const ch of alphabet) yield head + ch;
  }
}

/** The tokens of a term read without the grammar: `"phrase"` or a run of non-space characters. */
function tokens(text: string): string[] {
  return [...text.matchAll(/"[^"]*"|\S+/g)].map((m) => m[0]);
}

describe("searchTermGroups", () => {
  it("joins tokens around | into one group; spaces around | are optional", () => {
    // protects: the grammar's core rule — `a|b` and `a | b` are the same group
    const expected = [["кашел*", "кашл*"], ["сух*"]];
    expect(searchTermGroups("кашел*|кашл* сух*")).toEqual(expected);
    expect(searchTermGroups("кашел* | кашл* сух*")).toEqual(expected);
    expect(searchTermGroups("  кашел*  |кашл*\tсух*  ")).toEqual(expected);
    expect(searchTermGroups("a|b|c d e|f")).toEqual([["a", "b", "c"], ["d"], ["e", "f"]]);
  });

  it("a token not joined by | is a group of one", () => {
    // protects: a term without | keeps one group per word (the engines' match mode combines them)
    expect(searchTermGroups("dry cough")).toEqual([["dry"], ["cough"]]);
    expect(searchTermGroups("cough")).toEqual([["cough"]]);
  });

  it("drops empty alternatives; a term with no token has no group", () => {
    // protects: a stray | never produces an empty alternative or group
    expect(searchTermGroups("a|")).toEqual([["a"]]);
    expect(searchTermGroups("|a")).toEqual([["a"]]);
    expect(searchTermGroups("a||b")).toEqual([["a", "b"]]);
    expect(searchTermGroups("a | | b")).toEqual([["a", "b"]]);
    expect(searchTermGroups("a| |b c")).toEqual([["a", "b"], ["c"]]);
    expect(searchTermGroups("|")).toEqual([]);
    expect(searchTermGroups(" || ")).toEqual([]);
    expect(searchTermGroups("")).toEqual([]);
    expect(searchTermGroups("   ")).toEqual([]);
  });

  it("a quoted phrase is one token, an alternative like a word; | inside quotes is text", () => {
    // protects: phrases keep their quotes and words; a quoted | is not the operator
    expect(searchTermGroups('"dry cough"|wet x')).toEqual([['"dry cough"', "wet"], ["x"]]);
    expect(searchTermGroups('"a b"|"c d"')).toEqual([['"a b"', '"c d"']]);
    expect(searchTermGroups('"a|b" c')).toEqual([['"a|b"'], ["c"]]);
    expect(searchTermGroups('x|"a | b"')).toEqual([["x", '"a | b"']]);
    expect(searchTermGroups('"" a')).toEqual([['""'], ["a"]]);
  });

  it('a " that opens no phrase stays a character of its word', () => {
    // protects: tokens are the ones the engines read today — a phrase opens only at a token start, only when closed
    expect(searchTermGroups('a"b|c')).toEqual([['a"b', "c"]]);
    expect(searchTermGroups('"unclosed|x')).toEqual([['"unclosed', "x"]]);
    expect(searchTermGroups('x"a|b"')).toEqual([['x"a', 'b"']]);
    expect(searchTermGroups('"a b"c')).toEqual([['"a b"'], ["c"]]);
  });

  it("a term without | gives one group per token", () => {
    // protects: byte-identical rendering of every |-free term on every engine
    // ("a", '"' and " " are every character class both tokenizers tell apart)
    for (let length = 0; length <= 8; length++) {
      for (const text of strings(["a", '"', " "], length)) {
        expect(searchTermGroups(text), JSON.stringify(text)).toEqual(tokens(text).map((t) => [t]));
      }
    }
  });
});

describe("searchTermPhrase", () => {
  it("is the text inside a phrase token, undefined for a word", () => {
    // protects: the one phrase/word distinction the adapters render by
    expect(searchTermPhrase('"dry cough"')).toBe("dry cough");
    expect(searchTermPhrase('"a|b"')).toBe("a|b");
    expect(searchTermPhrase('""')).toBe("");
    expect(searchTermPhrase('"')).toBeUndefined();
    expect(searchTermPhrase('"unclosed')).toBeUndefined();
    expect(searchTermPhrase('a"')).toBeUndefined();
    expect(searchTermPhrase("cough*")).toBeUndefined();
  });
});

describe("searchTermFlat", () => {
  it("turns each | of the grammar into a space; a quoted | stays", () => {
    // protects: the flat term of the engines that OR every word
    expect(searchTermFlat("кашел*|кашл* сух*")).toBe("кашел* кашл* сух*");
    expect(searchTermFlat("a | b")).toBe("a   b");
    expect(searchTermFlat('"a|b"|c')).toBe('"a|b" c');
    expect(searchTermFlat("|")).toBe(" ");
  });

  it("returns a term without | unchanged", () => {
    // protects: byte-identical terms for the engines that read the term themselves
    for (const text of ["dry cough", '  red\t"big  cat"x  ', 'a"b c"', "", "-dog *"]) {
      expect(searchTermFlat(text)).toBe(text);
    }
  });

  it("separates exactly the alternatives of searchTermGroups", () => {
    // protects: the flat term and the groups agree on where the operators are
    const alphabet = ["a", '"', " ", "|"];
    for (let length = 0; length <= 6; length++) {
      for (const text of strings(alphabet, length)) {
        expect(searchTermGroups(searchTermFlat(text)).flat(), JSON.stringify(text)).toEqual(
          searchTermGroups(text).flat(),
        );
      }
    }
  });
});
