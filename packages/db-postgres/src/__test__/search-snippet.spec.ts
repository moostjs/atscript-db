import { describe, it, expect, beforeAll } from "vite-plus/test";
import { AtscriptDbTable, SNIPPET_HIT_END as E, SNIPPET_HIT_START as S } from "@atscript/db";

import { PostgresAdapter } from "../postgres-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

// `$snippet` on PostgreSQL: `ts_headline` with the configuration and query the
// match uses, run in an OUTER query over the already-limited page (never once
// per match), marking every hit of the field's text; the excerpt is cut from
// it. The live behaviour is in search-snippet.live.spec.ts.

const OPTIONS = `StartSel=${S}, StopSel=${E}, HighlightAll=true`;

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/search-snippet.as");
});

async function makeTable(Type: unknown, rows: unknown[] = []) {
  const driver = createMockDriver({ allResult: rows, getResult: { cnt: "3" } });
  const table = new AtscriptDbTable(Type as any, new PostgresAdapter(driver));
  await table.ensureTable();
  driver.calls.length = 0;
  return { driver, table };
}

const searchCall = (driver: { calls: Array<{ sql: string; params?: unknown[] }> }) =>
  driver.calls.find((c) => c.sql.includes("ts_headline("))!;

describe("[postgres] $snippet", () => {
  it("headlines the page in an outer query, with the match's own config and tsquery", async () => {
    // protects: cost — the page is ordered / cut / limited INSIDE; ts_headline only sees its rows
    const { driver, table } = await makeTable(fx.SnipArticle);
    await table.search("cough", {
      filter: {},
      controls: { $snippet: "body:8", $skip: 10, $limit: 5, $select: ["id"] },
    });
    const { sql, params } = searchCall(driver);
    expect(sql).toMatch(
      /^SELECT p\."id", ts_headline\('english', p\."body", plainto_tsquery\('english', \$\d+\), \$\d+\) AS "\$snippet" FROM \(/,
    );
    // the inner page: its own projection + the field's text, then ORDER BY / LIMIT / OFFSET
    expect(sql).toMatch(
      /FROM \(SELECT "id", "body" FROM "snip_articles" WHERE .* ORDER BY .* LIMIT \$\d+ OFFSET \$\d+\) AS p$/,
    );
    expect(sql.match(/ts_headline\(/g)).toHaveLength(1);
    expect(params!.at(-2)).toBe("cough");
    expect(params!.at(-1)).toBe(OPTIONS);
  });

  it("reads the field once: no extra column when the page reads it anyway", async () => {
    // protects: transfer — the text is not read twice when the projection holds it
    const { driver, table } = await makeTable(fx.SnipArticle);
    await table.search("cough", { filter: {}, controls: { $snippet: "body" } });
    const all = searchCall(driver).sql;
    expect(all).toMatch(/^SELECT p\.\*, ts_headline\('english', p\."body", /);
    expect(all).toMatch(/FROM \(SELECT \* FROM /);
    driver.calls.length = 0;
    await table.search("cough", {
      filter: {},
      controls: { $snippet: "body", $select: ["id", "body"] },
    });
    const listed = searchCall(driver).sql;
    expect(listed).toMatch(/^SELECT p\."id", p\."body", ts_headline\('english', p\."body", /);
    expect(listed).toMatch(/FROM \(SELECT "id", "body" FROM /);
  });

  it("uses websearch_to_tsquery when the index's match mode does", async () => {
    // protects: the headline marks what the match matched (same tsquery function and term)
    const { driver, table } = await makeTable(fx.SnipArticle);
    await table.search(
      "cough syrup",
      { filter: {}, controls: { $snippet: "summary" } },
      "snip_any",
    );
    const { sql, params } = searchCall(driver);
    expect(sql).toContain(`websearch_to_tsquery('english', $`);
    expect(params!.at(-2)).toBe("cough syrup");
  });

  it("uses the index's language configuration", async () => {
    // protects: stemming of the headline = stemming of the match
    const { driver, table } = await makeTable(fx.SnipRu);
    await table.search("простуда", { filter: {}, controls: { $snippet: "body" } });
    const { sql } = searchCall(driver);
    expect(sql).toMatch(/^SELECT p\.\*, ts_headline\('russian', /);
    expect(sql).toContain(`plainto_tsquery('russian', $`);
  });

  it("cuts the marked text to the excerpt: the window with the most hits, … where it is cut", async () => {
    // protects: the shared window and ellipsis rules on ts_headline output
    const long = "one two three four five six seven eight nine ten";
    const { table } = await makeTable(fx.SnipArticle, [
      // the whole text fits: no cut
      { id: 1, $snippet: `  Danger & ${S}cough${E} text  ` },
      // a hit in the middle: centred, cut at both ends
      { id: 2, $snippet: long.replace("six", `${S}six${E}`) },
      // a hit at the very start: cut at the end only
      { id: 3, $snippet: long.replace("one", `${S}one${E}`) },
      // the densest run of hits wins over the first hit
      { id: 4, $snippet: `${S}a${E} b c d e f g ${S}h${E} ${S}i${E} j` },
      // no hit in the field (matched through another field), a NULL field
      { id: 5, $snippet: "nothing relevant here" },
      { id: 6, $snippet: null },
    ]);
    const rows = await table.search("cough", {
      filter: {},
      controls: { $snippet: "body:4", $select: ["id"] },
    });
    expect(rows.map((r) => r.$snippet)).toEqual([
      [{ text: "Danger & " }, { text: "cough", hit: true }, { text: " text" }],
      [{ text: "…five " }, { text: "six", hit: true }, { text: " seven eight…" }],
      [{ text: "one", hit: true }, { text: " two three four…" }],
      [
        { text: "…g " },
        { text: "h", hit: true },
        { text: " " },
        { text: "i", hit: true },
        { text: " j" },
      ],
      [],
      [],
    ]);
    for (const row of rows) {
      expect(Object.keys(row).toSorted()).toEqual(["$snippet", "id"]);
    }
  });

  it("searchWithCount headlines its page; the count query does not", async () => {
    // protects: the count never computes a headline
    const { driver, table } = await makeTable(fx.SnipArticle, [
      { id: 1, $snippet: `${S}cough${E}` },
    ]);
    const page = await table.searchWithCount("cough", {
      filter: {},
      controls: { $snippet: "body", $limit: 1, $select: ["id"] },
    });
    expect(page.count).toBe(3);
    expect(page.data).toEqual([{ id: 1, $snippet: [{ text: "cough", hit: true }] }]);
    const count = driver.calls.find((c) => c.sql.includes("COUNT(*)"))!;
    expect(count.sql).not.toContain("ts_headline");
  });

  it("a search without $snippet is unchanged", async () => {
    // protects: no wrap, no headline when nobody asked for a snippet
    const { driver, table } = await makeTable(fx.SnipArticle);
    await table.search("cough", { filter: {}, controls: {} });
    const sql = driver.calls.at(-1)!.sql;
    expect(sql).toMatch(/^SELECT \* FROM "snip_articles" WHERE /);
    expect(sql).not.toContain("ts_headline");
  });
});
