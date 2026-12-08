import { describe, it, expect, beforeAll } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { INNODB_WORD_CLASS } from "../innodb-word-chars";
import { MysqlAdapter, mysqlRequireEveryTerm } from "../mysql-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

// `|` in a `$search` term joins words into a group of alternatives. Under
// `match "all"` (boolean mode) a group is one required subexpression
// `+(a b)`; natural-language mode ORs every word, so the term is flat there.

let fx: Record<string, any>;
let rank: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/fulltext-options.as");
  rank = await import("./fixtures/fulltext-rank.as");
});

function setup(Type: unknown) {
  const driver = createMockDriver({ get: [["COUNT(*)", { cnt: 0 }]], allResult: [] } as any);
  const table = new DbSpace(() => new MysqlAdapter(driver)).getTable(Type as any) as any;
  return { driver, table };
}

type TDriver = ReturnType<typeof createMockDriver>;
const searchCall = (driver: TDriver) =>
  driver.calls.find((c) => c.sql.includes("AGAINST") && !c.sql.includes("COUNT"))!;

describe("mysqlRequireEveryTerm — groups of alternatives", () => {
  it("a group is one required +(a b) of optional alternatives", () => {
    // protects: the boolean-mode rendering of the grammar
    expect(mysqlRequireEveryTerm("cough*|coughing dry")).toBe("+(cough* coughing) +dry");
    expect(mysqlRequireEveryTerm("кашел*|кашл* сух*")).toBe("+(кашел* кашл*) +сух*");
    expect(mysqlRequireEveryTerm("fox|dog|cat den|lair")).toBe("+(fox dog cat) +(den lair)");
  });

  it("each alternative keeps its single-token rendering", () => {
    // protects: phrases, prefixes and multi-word chunks inside a group
    expect(mysqlRequireEveryTerm('"dry cough"|wet night')).toBe('+("dry cough" wet) +night');
    // a chunk of several InnoDB words stays AND-ed inside its alternative
    expect(mysqlRequireEveryTerm("e-mail|email")).toBe("+((e +mail) email)");
    expect(mysqlRequireEveryTerm("lazy,dog|fox")).toBe("+((+lazy +dog) fox)");
    expect(mysqlRequireEveryTerm('"a|b" fox')).toBe('"a b" +fox');
  });

  it("a group is required only when an alternative can match", () => {
    // protects: today's short/stop-word rule — requiring a group no row can match finds nothing
    expect(mysqlRequireEveryTerm("the|fox dog")).toBe("+(the fox) +dog");
    expect(mysqlRequireEveryTerm("ni*|ox dog")).toBe("+(ni* ox) +dog");
    expect(mysqlRequireEveryTerm("an|of cat")).toBe("(an of) +cat");
    expect(mysqlRequireEveryTerm('"the a"|ox fox')).toBe('("the a" ox) +fox');
  });

  it("drops wordless alternatives", () => {
    // protects: `,|x`, `""|***` never yield an empty group
    expect(mysqlRequireEveryTerm(",|fox")).toBe("+fox");
    expect(mysqlRequireEveryTerm(',|""|*** dog')).toBe("+dog");
  });

  it("user input never reaches the boolean syntax", () => {
    // protects: the only parentheses are the groups' own
    const attempts = [
      "+fox|-lazy (x|y)",
      'fox"|" -lazy',
      "a|b|c",
      "fox|(den) ~ox|@3",
      ")|(|)",
      '"unclosed|phrase',
      "'; DROP|TABLE t; --",
    ];
    const word = `${INNODB_WORD_CLASS}+`;
    const item = `\\+?(?:${word}\\*?|"${word}(?: ${word})*")`;
    const alt = `(?:${word}\\*?|"${word}(?: ${word})*"|\\(${item}(?: ${item})*\\))`;
    const group = `\\+?\\(${alt}(?: ${alt})+\\)`;
    const part = `(?:${item}|${group})`;
    const grammar = new RegExp(`^(?:${part}(?: ${part})*)?$`, "u");
    for (const text of attempts) expect(mysqlRequireEveryTerm(text), text).toMatch(grammar);
    expect(mysqlRequireEveryTerm("+fox|-lazy (x|y)")).toBe("+(fox lazy) (x y)");
  });

  it("a term without | renders one part per word", () => {
    // protects: byte-identical AGAINST text for |-free terms (pinned output; fulltext-options.spec.ts pins more)
    expect(mysqlRequireEveryTerm('  red\t"big  cat"x  ')).toBe('+red +"big cat" x');
  });
});

describe("MysqlAdapter — grouped search", () => {
  it('"all": the boolean-mode term is grouped, for the match and the relevance order', async () => {
    // protects: one term for MATCH and ORDER BY MATCH
    const { driver, table } = setup(fx.FtoDoc);
    await table.search("cough*|coughing dry", {});
    const { sql, params } = searchCall(driver);
    expect(sql).toContain("MATCH(`body`) AGAINST(? IN BOOLEAN MODE)");
    expect(params?.filter((p) => typeof p === "string")).toEqual([
      "+(cough* coughing) +dry",
      "+(cough* coughing) +dry",
    ]);
  });

  it("natural-language mode: flat — | is a separator", async () => {
    // protects: every word OR-ed already; no grouping, no | sent to the parser
    const { driver, table } = setup(rank.FtPlain);
    await table.search("cough|coughing dry", {});
    const { sql, params } = searchCall(driver);
    expect(sql).toContain("AGAINST(? IN NATURAL LANGUAGE MODE)");
    expect(params?.[0]).toBe("cough coughing dry");
  });

  it("natural-language mode: a term without | is sent as typed", async () => {
    // protects: byte-identical AGAINST text
    const { driver, table } = setup(rank.FtPlain);
    await table.search('  red\t"big  cat"x  ', {});
    expect(searchCall(driver).params?.[0]).toBe('  red\t"big  cat"x  ');
  });
});
