import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vite-plus/test";
import { DbError } from "@atscript/db";

import { createTestSpace, prepareFixtures } from "./test-utils";

// `$snippet` on MongoDB: Atlas Search's own highlighter (`highlight` in the
// `$search` stage, read through `{ $meta: "searchHighlights" }` on the returned
// rows). A classic text index (`$text`) has no highlighter and refuses it.

const mongo = createTestSpace();

beforeAll(prepareFixtures);

let aggregate: ReturnType<typeof vi.fn>;
let fx: Record<string, any>;

beforeEach(async () => {
  fx = await import("./fixtures/search-collection.as");
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A table whose collection's aggregate() is captured; `rows` answers every call. */
function tableOf(Type: unknown, rows: (pipeline: any[]) => unknown[] = () => []) {
  const table = mongo.getTable(Type as never) as any;
  const adapter = mongo.getAdapter(Type as never) as any;
  aggregate = vi.fn((pipeline: any[]) => ({ toArray: async () => rows(pipeline) }));
  vi.spyOn(adapter, "collection", "get").mockReturnValue({ aggregate } as never);
  return table;
}

const pipelines = (): any[][] => aggregate.mock.calls.map((call) => call[0] as any[]);

const S = "﷐";

const HIGHLIGHT = [
  {
    path: "subject",
    score: 1.2,
    texts: [
      { value: "A dry ", type: "text" },
      { value: "cough", type: "hit" },
      { value: " at night", type: "text" },
    ],
  },
];

describe("[mongo] $snippet — Atlas Search highlighting", () => {
  it("asks the search stage to highlight the field and reads the highlights on the page rows", async () => {
    // protects: highlight in $search; $meta read after $skip / $limit, never per match
    const table = tableOf(fx.Ticket, () => [
      {
        _id: "1",
        subject: "A dry cough at night",
        __atscript_snippet: HIGHLIGHT,
        __atscript_snippet_text: "A dry cough at night",
      },
    ]);
    const rows = await table.search("cough", {
      filter: {},
      controls: { $snippet: "subject", $skip: 5, $limit: 3 },
    });
    const [pipeline] = pipelines();
    expect(pipeline[0].$search.highlight).toEqual({ path: "subject", maxNumPassages: 1 });
    const limitAt = pipeline.findIndex((stage) => "$limit" in stage);
    const readAt = pipeline.findIndex((stage) => "$addFields" in stage);
    expect(pipeline[limitAt - 1]).toEqual({ $skip: 5 });
    expect(readAt).toBeGreaterThan(limitAt);
    expect(pipeline[readAt]).toEqual({
      $addFields: {
        __atscript_snippet: { $meta: "searchHighlights" },
        __atscript_snippet_text: "$subject",
      },
    });
    expect(rows).toEqual([
      {
        _id: "1",
        subject: "A dry cough at night",
        $snippet: [{ text: "A dry " }, { text: "cough", hit: true }, { text: " at night" }],
      },
    ]);
  });

  it("an inclusion $select keeps the helper fields; the rows come back without them", async () => {
    // protects: the projection does not drop the highlights before they are read
    const table = tableOf(fx.Ticket, () => [
      { _id: "1", __atscript_snippet: HIGHLIGHT, __atscript_snippet_text: "A dry cough at night" },
    ]);
    const rows = await table.search("cough", {
      filter: {},
      controls: { $snippet: "subject", $select: ["_id"] },
    });
    expect(pipelines()[0].at(-1)).toEqual({
      $project: { _id: 1, __atscript_snippet: 1, __atscript_snippet_text: 1 },
    });
    expect(rows).toEqual([{ _id: "1", $snippet: expect.any(Array) }]);
  });

  it("a renamed field is highlighted by its stored path", async () => {
    // protects: the logical → document path mapping (@db.column)
    const table = tableOf(fx.RenamedSearch);
    await table.search("x", { filter: {}, controls: { $snippet: "username" } });
    const [pipeline] = pipelines();
    expect(pipeline[0].$search.highlight.path).toBe("handle");
    expect(pipeline.find((stage) => "$addFields" in stage).$addFields.__atscript_snippet_text).toBe(
      "$handle",
    );
  });

  it("searchWithCount without a filter: the page highlights, $searchMeta does not", async () => {
    // protects: the count stage carries no highlight option
    const table = tableOf(fx.Ticket, (pipeline) =>
      "$searchMeta" in pipeline[0] ? [{ count: { total: 7 } }] : [],
    );
    const page = await table.searchWithCount("cough", {
      filter: {},
      controls: { $snippet: "subject", $limit: 2 },
    });
    expect(page.count).toBe(7);
    const [data, meta] = pipelines();
    expect(data[0].$search.highlight).toBeDefined();
    expect(meta[0].$searchMeta.highlight).toBeUndefined();
  });

  it("searchWithCount with a filter: page and count apart, no $facet", async () => {
    // protects: a $facet would hold — and highlight — every match
    const table = tableOf(fx.Ticket, (pipeline) =>
      pipeline.some((stage) => "$count" in stage) ? [{ count: 4 }] : [],
    );
    const page = await table.searchWithCount("cough", {
      filter: { subject: { $ne: "x" } },
      controls: { $snippet: "subject", $limit: 2 },
    });
    expect(page.count).toBe(4);
    const all = pipelines();
    expect(all).toHaveLength(2);
    expect(all.some((p) => p.some((stage) => "$facet" in stage))).toBe(false);
    const [data, count] = all;
    expect(data[0].$search.highlight).toBeDefined();
    expect(count[0].$search.highlight).toBeUndefined();
    expect(count.at(-1)).toEqual({ $count: "count" });
  });

  it("a search without $snippet keeps its pipelines", async () => {
    // protects: no highlight, no helper stage when nobody asked
    const table = tableOf(fx.Ticket);
    await table.search("cough", { filter: {}, controls: {} });
    const [pipeline] = pipelines();
    expect(pipeline[0].$search.highlight).toBeUndefined();
    expect(JSON.stringify(pipeline)).not.toContain("searchHighlights");
  });

  it("a classic text index refuses $snippet (NOT_SUPPORTED)", async () => {
    // protects: no JavaScript fallback — $text has no highlighter
    const table = tableOf(fx.Article);
    const error = await table
      .search("cough", { filter: {}, controls: { $snippet: "body" } })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DbError);
    expect(error.code).toBe("NOT_SUPPORTED");
    expect(error.errors[0].path).toBe("$snippet");
    expect(aggregate).not.toHaveBeenCalled();
  });

  it("a field the Atlas index does not map is refused", async () => {
    // protects: membership — Person's static index maps username and bio only
    const table = tableOf(fx.Ticket);
    const error = await table
      .search("cough", { filter: {}, controls: { $snippet: "_id" } })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DbError);
    expect(error.code).toBe("INVALID_QUERY");
  });
});

/** The `$snippet` of a row whose highlights / field text the search stage returned. */
async function partsOf(highlights: unknown, value: unknown, size: number) {
  const table = tableOf(fx.Ticket, () => [
    { _id: "1", __atscript_snippet: highlights, __atscript_snippet_text: value },
  ]);
  const [row] = await table.search("cough", {
    filter: {},
    controls: { $snippet: `subject:${size}`, $select: ["_id"] },
  });
  return row.$snippet;
}

/** An Atlas Search highlight passage: plain text, one hit, plain text. */
function passage(score: number, before: string, hit: string, after: string) {
  return {
    score,
    texts: [
      { value: before, type: "text" },
      { value: hit, type: "hit" },
      { value: after, type: "text" },
    ],
  };
}

describe("[mongo] $snippet — the excerpt of a highlight", () => {
  const text = "First sentence here. A dry cough at night keeps you up. Last one.";

  it("takes the best-scoring passage and marks the cuts by its place in the text", async () => {
    // protects: … where the passage leaves words of the field out
    const parts = await partsOf(
      [
        passage(0.5, "First sentence ", "here", "."),
        passage(2, "A dry ", "cough", " at night keeps you up."),
      ],
      text,
      20,
    );
    expect(parts).toEqual([
      { text: "…A dry " },
      { text: "cough", hit: true },
      { text: " at night keeps you up…" },
    ]);
  });

  it("clips a long passage to `size` words around its hits", async () => {
    // protects: the size on Atlas (no word limit of its own), by the shared window rule
    const parts = await partsOf(
      [passage(1, "A dry ", "cough", " at night keeps you up.")],
      text,
      3,
    );
    expect(parts).toEqual([{ text: "…dry " }, { text: "cough", hit: true }, { text: " at…" }]);
  });

  it("a passage that is the whole text is not cut", async () => {
    // protects: no ellipsis on an uncut excerpt
    const parts = await partsOf([passage(1, "A ", "cough", ".")], "A cough.", 20);
    expect(parts).toEqual([{ text: "A " }, { text: "cough", hit: true }, { text: "." }]);
  });

  it("no highlight or no text gives []", async () => {
    // protects: the no-hit rule
    expect(await partsOf([], text, 20)).toEqual([]);
    expect(await partsOf(undefined, text, 20)).toEqual([]);
    expect(await partsOf([passage(1, "a ", "b", "")], undefined, 20)).toEqual([]);
  });

  it("markers never leak into the parts", async () => {
    // protects: the private markers stay internal
    const parts = await partsOf([passage(1, "<b>x</b> ", "cough", "")], "<b>x</b> cough", 20);
    expect(parts.map((p: { text: string }) => p.text).join("")).toBe("<b>x</b> cough");
    expect(JSON.stringify(parts)).not.toContain(S);
  });
});
