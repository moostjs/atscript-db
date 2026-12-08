import { describe, it, expect, beforeAll } from "vite-plus/test";
import { AtscriptDbTable, SNIPPET_HIT_END as E, SNIPPET_HIT_START as S } from "@atscript/db";

import { PostgresAdapter } from "../postgres-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

// `|` in a `$search` term joins words into a group of alternatives. On
// PostgreSQL the tsquery is ONE SQL fragment: the groups of one stay one text
// through the index's function, each group is `(fn(a) || fn(b))`, the parts
// are `&&`-ed — and the match, the ts_rank order and the ts_headline of a
// `$snippet` all read that same fragment. Under `match "any"` the term is flat.

const OPTIONS = `StartSel=${S}, StopSel=${E}, HighlightAll=true`;

let fx: Record<string, any>;
let rank: Record<string, any>;
let snip: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/fulltext-options.as");
  rank = await import("./fixtures/fulltext-rank.as");
  snip = await import("./fixtures/search-snippet.as");
});

function setup(Type: unknown) {
  const driver = createMockDriver({ getResult: { cnt: "0" } });
  const table = new AtscriptDbTable(Type as any, new PostgresAdapter(driver));
  table.getMetadata();
  return { driver, table };
}

type TDriver = ReturnType<typeof createMockDriver>;
const searchCall = (driver: TDriver) =>
  driver.calls.find((c) => c.sql.includes("to_tsquery") && !c.sql.includes("COUNT"))!;

/** `plainto_tsquery('english', $n)` / `websearch_to_tsquery('russian', $n)` for each `$n`. */
const plain = (n: number) => `plainto_tsquery('english', $${n})`;
const web = (n: number) => `websearch_to_tsquery('russian', $${n})`;

describe("PostgresAdapter — groups of alternatives", () => {
  it("default (plainto): the single words stay one text, a group is (a || b), the parts &&-ed", async () => {
    // protects: the shape of the grouped tsquery, in the match AND the rank, params in order
    const { driver, table } = setup(rank.FtPlain);
    await table.search("cough|coughing dry", {} as any);
    const { sql, params } = searchCall(driver);
    expect(sql).toContain(`@@ (${plain(1)} && (${plain(2)} || ${plain(3)}))`);
    expect(sql).toContain(`ts_rank(`);
    expect(sql).toContain(`(${plain(4)} && (${plain(5)} || ${plain(6)}))) DESC`);
    expect(params?.slice(0, 6)).toEqual(["dry", "cough", "coughing", "dry", "cough", "coughing"]);
  });

  it('"all" (websearch): the single tokens keep websearch syntax as one text', async () => {
    // protects: `-word`, `or` and phrases outside a group still read by websearch_to_tsquery
    const { driver, table } = setup(fx.FtoDoc);
    await table.search('"сухой кашель"|кашля -нет', {} as any, "ft_body");
    const { sql, params } = searchCall(driver);
    expect(sql).toContain(`@@ (${web(1)} && (${web(2)} || ${web(3)}))`);
    expect(params?.slice(0, 3)).toEqual(["-нет", '"сухой кашель"', "кашля"]);
  });

  it("a term of groups only has no single-word part; several groups are &&-ed", async () => {
    // protects: no empty websearch call, no extra parentheses
    const { driver, table } = setup(fx.FtoDoc);
    await table.search("кашель|кашля", {} as any, "ft_body");
    expect(searchCall(driver).sql).toContain(`@@ (${web(1)} || ${web(2)})`);
    expect(searchCall(driver).params?.slice(0, 2)).toEqual(["кашель", "кашля"]);
    driver.calls.length = 0;
    await table.search("кашель|кашля сухой|сухого", {} as any, "ft_body");
    expect(searchCall(driver).sql).toContain(
      `@@ ((${web(1)} || ${web(2)}) && (${web(3)} || ${web(4)}))`,
    );
  });

  it('"any": flat — every token OR-ed, | a separator', async () => {
    // protects: no grouping where every word is optional anyway
    const { driver, table } = setup(fx.FtoDoc);
    await table.search('кашель|кашля "сухой кашель"|-нет', {} as any, "ft_title");
    const { sql, params } = searchCall(driver);
    expect(sql).toContain(`@@ ${web(1)}`);
    expect(params?.[0]).toBe('кашель or кашля or "сухой кашель" or нет');
  });

  it("a term without | is one call over the text as typed (any: its tokens OR-ed)", async () => {
    // protects: byte-identical SQL and params for every |-free term
    const typed = '  red\t"big  cat"x  ';
    for (const [Type, index, fn] of [
      [rank.FtPlain, undefined, "plainto_tsquery('english', $1)"],
      [fx.FtoDoc, "ft_body", "websearch_to_tsquery('russian', $1)"],
    ] as const) {
      const { driver, table } = setup(Type);
      await table.search(typed, {} as any, index);
      const { sql, params } = searchCall(driver);
      expect(sql).toContain(`@@ ${fn}`);
      expect(sql).not.toContain("&&");
      expect(params?.[0]).toBe(typed);
    }
    const { driver, table } = setup(fx.FtoDoc);
    await table.search(typed, {} as any, "ft_title");
    expect(searchCall(driver).params?.[0]).toBe('red or "big  cat" or x');
  });

  it("a | that joins nothing is a space", async () => {
    // protects: `a|` has no group, and no grammar | reaches the engine
    const { driver, table } = setup(rank.FtPlain);
    await table.search("cough|", {} as any);
    expect(searchCall(driver).sql).toContain(`@@ ${plain(1)}`);
    expect(searchCall(driver).params?.[0]).toBe("cough ");
  });

  it("$snippet: the headline reads the match's own fragment, numbered after the page", async () => {
    // protects: one tsquery for match, rank and headline — never a re-derived term
    const { driver, table } = setup(snip.SnipArticle);
    await table.search("cough|syrup night", {
      filter: {},
      controls: { $snippet: "body", $limit: 5, $select: ["id"] },
    });
    const { sql, params } = driver.calls.find((c) => c.sql.includes("ts_headline("))!;
    const n = params!.length;
    expect(sql).toContain(
      `ts_headline('english', p."body", (${plain(n - 3)} && (${plain(n - 2)} || ${plain(n - 1)})), $${n}) AS "$snippet"`,
    );
    expect(params!.slice(-4)).toEqual(["night", "cough", "syrup", OPTIONS]);
    // the page binds the same three texts for the match and for the rank
    expect(params!.filter((p) => p === "syrup")).toHaveLength(3);
  });

  it("searchWithCount and a grouped aggregate bind the fragment's params", async () => {
    // protects: every search predicate reads the one fragment
    const { driver, table } = setup(rank.FtPlain);
    await table.searchWithCount("cough|coughing dry", {} as any);
    const count = driver.calls.find((c) => c.sql.includes("COUNT(*)"))!;
    expect(count.sql).toContain(`@@ (${plain(1)} && (${plain(2)} || ${plain(3)}))`);
    expect(count.params).toEqual(["dry", "cough", "coughing"]);
    driver.calls.length = 0;
    await table.aggregate({
      filter: {},
      controls: { $groupBy: ["title"], $select: ["title"], $search: "cough|coughing dry" },
    } as any);
    const agg = driver.calls.find((c) => c.sql.includes("GROUP BY"))!;
    expect(agg.sql).toContain(`@@ (${plain(1)} && (${plain(2)} || ${plain(3)}))`);
    expect(agg.params?.slice(0, 3)).toEqual(["dry", "cough", "coughing"]);
  });
});
