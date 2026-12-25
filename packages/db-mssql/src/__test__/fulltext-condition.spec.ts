import { describe, it, expect } from "vite-plus/test";
import { DbError } from "@atscript/db";

import { containsCondition } from "../fulltext/condition";

// A `$search` term as CONTAINS conditions: every token is quoted text, so no
// user input reaches the condition syntax.

const any = (text: string, stem = false) => containsCondition(text, { mode: "any", stem });
const all = (text: string, stopwords?: string[], stem = false) =>
  containsCondition(text, { mode: "all", stem, stopwords: stopwords && new Set(stopwords) });

const ENGLISH_STOPWORDS = ["the", "a", "an", "and", "of", "x", "y", "b"];

describe("containsCondition", () => {
  it('"any" (the default): one condition, every alternative OR-ed', () => {
    expect(any("quick fox")).toEqual({
      match: ['"quick" OR "fox"'],
      rank: '"quick" OR "fox"',
    });
    expect(any("leaf|leaves green")).toEqual({
      match: ['"leaf" OR "leaves" OR "green"'],
      rank: '"leaf" OR "leaves" OR "green"',
    });
  });

  it('"all": one condition per group, alternatives OR-ed inside it', () => {
    expect(all("leaf|leaves green")).toEqual({
      match: ['("leaf" OR "leaves")', '"green"'],
      rank: '"leaf" OR "leaves" OR "green"',
    });
    expect(all("leaf | leaves | green")).toEqual({
      match: ['("leaf" OR "leaves" OR "green")'],
      rank: '"leaf" OR "leaves" OR "green"',
    });
  });

  it("words become word forms with a language; prefixes and phrases never do", () => {
    expect(any("run", true)?.match).toEqual(['FORMSOF(INFLECTIONAL, "run")']);
    expect(all("книга|книги сух*", undefined, true)).toEqual({
      match: ['(FORMSOF(INFLECTIONAL, "книга") OR FORMSOF(INFLECTIONAL, "книги"))', '"сух*"'],
      rank: 'FORMSOF(INFLECTIONAL, "книга") OR FORMSOF(INFLECTIONAL, "книги") OR "сух*"',
    });
    expect(any('"green leaf"', true)?.match).toEqual(['"green leaf"']);
  });

  it("prefixes: one trailing star; stars elsewhere stay text", () => {
    expect(any("leaf*")?.match).toEqual(['"leaf*"']);
    expect(any("leaf**")?.match).toEqual(['"leaf*"']);
    expect(any("*leaf")?.match).toEqual(['"*leaf"']);
    expect(any("quick*fox")?.match).toEqual(['"quick*fox"']);
  });

  it("a phrase stays one phrase; `|` inside it is text", () => {
    expect(all('"green leaf"|"fallen leaves"')?.match).toEqual([
      '("green leaf" OR "fallen leaves")',
    ]);
    expect(any('"leaf|leaves"')?.match).toEqual(['"leaf|leaves"']);
  });

  it("the condition syntax is never the user's: operators are words, a `\"` is removed", () => {
    expect(any("AND OR NOT NEAR ~ &!")?.match).toEqual(['"AND" OR "OR" OR "NOT" OR "NEAR"']);
    expect(all("fox AND zebra")?.match).toEqual(['"fox"', '"AND"', '"zebra"']);
    expect(any('ab"cd')?.match).toEqual(['"abcd"']);
    expect(any('"unclosed')?.match).toEqual(['"unclosed"']);
    expect(any("x(y) 'q' -z")?.match).toEqual(['"x(y)" OR "\'q\'" OR "-z"']);
    // adjacent terms are always joined by an operator
    for (const text of ["a b", '"a" "b"', "a|b c", '"a b"c']) {
      for (const condition of [...any(text)!.match, ...all(text)!.match]) {
        expect(condition, text).not.toMatch(/"\s+"/);
      }
    }
  });

  it("a token without a letter or digit is dropped; no token left: undefined", () => {
    expect(any("( ' - * \" leaf")?.match).toEqual(['"leaf"']);
    for (const text of ["|", "||", " | ", "(", '""', "* -", "   "]) {
      expect(any(text), text).toBeUndefined();
      expect(all(text), text).toBeUndefined();
    }
  });

  it('"all" under a stop list leaves out a group of stop words only', () => {
    expect(all("the quick fox", ENGLISH_STOPWORDS)).toEqual({
      match: ['"quick"', '"fox"'],
      rank: '"quick" OR "fox"',
    });
    // every run of letters or digits counts: `x-y` and `a:b` are stop words only
    expect(all("x-y fox a:b", ENGLISH_STOPWORDS)?.match).toEqual(['"fox"']);
    // a group with one other alternative stays, the stop word in it too
    expect(all("the|fox quick", ENGLISH_STOPWORDS)?.match).toEqual(['("the" OR "fox")', '"quick"']);
    // a phrase of stop words only is dropped; a prefix never is
    expect(all('"the and" fox', ENGLISH_STOPWORDS)?.match).toEqual(['"fox"']);
    expect(all("a* fox", ENGLISH_STOPWORDS)?.match).toEqual(['"a*"', '"fox"']);
    // stop words only: nothing left
    expect(all("the of", ENGLISH_STOPWORDS)).toBeUndefined();
    // case does not matter
    expect(all("THE fox", ENGLISH_STOPWORDS)?.match).toEqual(['"fox"']);
  });

  it('"any" and a table without a stop list keep stop words', () => {
    expect(
      containsCondition("the fox", { mode: "any", stem: false, stopwords: new Set(["the"]) })
        ?.match,
    ).toEqual(['"the" OR "fox"']);
    expect(all("the fox")?.match).toEqual(['"the"', '"fox"']);
  });

  it("a condition longer than 4,000 characters is refused at $search", () => {
    const word = "abcdefghi";
    const fits = Array.from({ length: 250 }, () => word).join(" ");
    expect(any(fits)!.rank.length).toBeLessThanOrEqual(4000);
    const long = Array.from({ length: 400 }, () => word).join(" ");
    let error: unknown;
    try {
      any(long);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DbError);
    expect((error as DbError).code).toBe("INVALID_QUERY");
    expect((error as DbError).errors[0]).toMatchObject({
      path: "$search",
      message: "The search text is too long for SQL Server full-text search",
    });
    // word forms take more room
    expect(() => all(Array.from({ length: 140 }, () => word).join(" "), undefined, true)).toThrow(
      DbError,
    );
  });
});
