import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { PostgresAdapter } from "../postgres-adapter";
import { PgDriver } from "../pg-driver";
import { prepareFixtures } from "./test-utils";
import { pgReachable, recreatePgDatabase, dropPgDatabase } from "./live-server";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// Server-gated: runs against a live PostgreSQL when one is reachable, skips
// otherwise. `$snippet` from PostgreSQL's own `ts_headline` — the index's
// text search configuration decides the hits (Russian stemming included).

const DB = "search_snippet";

const reachable = await pgReachable();

let fx: Record<string, any>;
let driver: PgDriver;

const space = () => new DbSpace(() => new PostgresAdapter(driver));

const LONG =
  "one two three four five six seven eight nine ten eleven twelve cough thirteen fourteen " +
  "fifteen sixteen seventeen eighteen nineteen twenty";

describe.skipIf(!reachable)("[postgres live] $snippet", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/search-snippet.as");
    driver = new PgDriver({ connectionString: await recreatePgDatabase(DB) });
    const result = await new SchemaSync(space()).run([fx.SnipArticle, fx.SnipRu], { force: true });
    expect(result.status).toBe("synced");
    await space()
      .getTable(fx.SnipArticle)
      .insertMany([
        { id: 1, title: "Syrup", body: "A dry cough at night.", refNo: 1, note: "n", summary: "s" },
        { id: 2, title: "Long", body: LONG, refNo: 2, note: "n", summary: "s" },
        { id: 3, title: "Cough title", body: "nothing here", refNo: 3, note: "n", summary: "s" },
        { id: 4, title: "Cough, no body", refNo: 4, note: "n", summary: "s" },
        {
          id: 5,
          title: "Markup",
          body: "<b>Danger</b> & cough <script>alert(1)</script>",
          refNo: 5,
          note: "n",
          summary: "s",
        },
      ] as never);
    await space()
      .getTable(fx.SnipRu)
      .insertMany([{ id: 1, body: "Симптомы простуды проходят за неделю." }] as never);
  });

  afterAll(async () => {
    await driver?.close();
    await dropPgDatabase(DB);
  });

  it("marks the hits; a whole short text is not cut; stored markup stays text", async () => {
    // protects: ts_headline hits → parts, no ellipsis on an uncut text
    const rows = await space()
      .getTable(fx.SnipArticle)
      .search("cough", { filter: { id: 1 }, controls: { $snippet: "body" } } as never);
    expect((rows[0] as any).$snippet).toEqual([
      { text: "A dry " },
      { text: "cough", hit: true },
      { text: " at night." },
    ]);
    const markup = await space()
      .getTable(fx.SnipArticle)
      .search("cough", { filter: { id: 5 }, controls: { $snippet: "body" } } as never);
    expect((markup[0] as any).$snippet).toEqual([
      { text: "<b>Danger</b> & " },
      { text: "cough", hit: true },
      { text: " <script>alert(1)</script>" },
    ]);
  });

  it("a cut excerpt: … at the cut ends, at most `size` words", async () => {
    // protects: the ellipsis rule and the size on real headlines
    const rows = await space()
      .getTable(fx.SnipArticle)
      .search("cough", { filter: { id: 2 }, controls: { $snippet: "body:5" } } as never);
    // `cough` is word 13 of 20: the 5-word window is centred on it
    expect((rows[0] as any).$snippet).toEqual([
      { text: "…eleven twelve " },
      { text: "cough", hit: true },
      { text: " thirteen fourteen…" },
    ]);
  });

  it("a field without a hit — matched elsewhere, or null — gives []", async () => {
    // protects: the no-hit rule
    const rows = await space()
      .getTable(fx.SnipArticle)
      .search("cough", {
        filter: { id: { $in: [3, 4] } },
        controls: { $snippet: "body" },
      } as never);
    expect(rows.map((r: any) => r.$snippet)).toEqual([[], []]);
  });

  it("the index's configuration stems the hits (russian)", async () => {
    // protects: the engine's own stemmer decides the hit — простуда finds простуды
    const rows = await space()
      .getTable(fx.SnipRu)
      .search("простуда", { filter: {}, controls: { $snippet: "body" } } as never);
    expect((rows[0] as any).$snippet).toEqual([
      { text: "Симптомы " },
      { text: "простуды", hit: true },
      { text: " проходят за неделю." },
    ]);
  });

  it("searchWithCount: the page carries snippets, the count every match; $select may leave the field out", async () => {
    // protects: the outer-query headline does not change the count or the page
    const page = await space()
      .getTable(fx.SnipArticle)
      .searchWithCount("cough", {
        filter: {},
        controls: { $snippet: "body", $sort: { id: 1 }, $limit: 2, $skip: 0, $select: ["id"] },
      } as never);
    expect(page.count).toBe(5);
    expect(page.data.map((r: any) => r.id)).toEqual([1, 2]);
    expect(page.data.every((r: any) => r.$snippet.length > 0)).toBe(true);
    expect(Object.keys(page.data[0]!).toSorted()).toEqual(["$snippet", "id"]);
  });
});
