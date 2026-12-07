import { describe, it, expect, beforeAll, afterEach } from "vite-plus/test";
import { AtscriptDbTable, DbError } from "@atscript/db";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { RecordingDriver, prepareFixtures } from "./test-utils";

// `$snippet` on SQLite: FTS5's own `snippet()` marks the hits (its tokenizer
// decides what matched), the excerpt comes back as safe parts, and only the
// returned page is snippeted.

/** Records each `all()` statement's params and how many rows it returned. */
class Recorder extends RecordingDriver {
  readonly reads: Array<{ sql: string; params: unknown[]; rows: number }> = [];
  override all<T = Record<string, unknown>>(sql: string, params?: unknown[], opts?: any): T[] {
    const rows = super.all<T>(sql, params, opts);
    this.reads.push({ sql, params: params ?? [], rows: rows.length });
    return rows;
  }
}

let fx: Record<string, any>;
let inner: BetterSqlite3Driver | undefined;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/search-snippet.as");
});

afterEach(() => {
  inner?.close();
  inner = undefined;
});

const LONG =
  "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen " +
  "sixteen seventeen eighteen nineteen twenty cough twentyone twentytwo twentythree twentyfour " +
  "twentyfive twentysix twentyseven twentyeight twentynine thirty thirtyone thirtytwo";

const ROWS = [
  {
    id: 1,
    title: "Syrup",
    body: "A persistent cough can last weeks; honey helps a dry cough at night.",
    refNo: 10,
    content: { lead: "Remedies" },
    note: "n",
    summary: "s",
  },
  {
    id: 2,
    title: "Long read",
    body: LONG,
    refNo: 11,
    content: { lead: "x" },
    note: "n",
    summary: "s",
  },
  {
    id: 3,
    title: "Markup",
    body: "<b>Danger</b> & cough <script>alert(1)</script>",
    refNo: 12,
    content: { lead: "x" },
    note: "n",
    summary: "s",
  },
  {
    id: 4,
    title: "Cough in the title",
    body: "nothing here",
    refNo: 13,
    content: { lead: "x" },
    note: "n",
    summary: "s",
  },
  {
    id: 5,
    title: "Cough, no body",
    refNo: 14,
    content: { lead: "a cough lead" },
    note: "n",
    summary: "s",
  },
  {
    id: 6,
    title: "Numbered",
    body: "plain words",
    refNo: 77,
    content: { lead: "x" },
    note: "n",
    summary: "cough summary",
  },
];

async function setup(driver?: (inner: BetterSqlite3Driver) => BetterSqlite3Driver | Recorder) {
  inner = new BetterSqlite3Driver(":memory:");
  const used = driver ? driver(inner) : inner;
  const table = new AtscriptDbTable(fx.SnipArticle, new SqliteAdapter(used as any));
  await table.ensureTable();
  await table.syncIndexes();
  for (const row of ROWS) await table.insertOne(row as any);
  return table;
}

const byId = (rows: any[]) => Object.fromEntries(rows.map((r) => [r.id, r.$snippet]));

async function rejection(promise: Promise<unknown>): Promise<DbError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DbError);
  return error as DbError;
}

describe("SqliteAdapter — $snippet", () => {
  it("each row carries the excerpt of the field around its hits, as parts", async () => {
    // protects: the excerpt shape — plain text parts and hit parts, nothing else
    const table = await setup();
    const rows = await table.search("cough", { filter: { id: 1 }, controls: { $snippet: "body" } });
    expect(rows[0].$snippet).toEqual([
      { text: "A persistent " },
      { text: "cough", hit: true },
      { text: " can last weeks; honey helps a dry " },
      { text: "cough", hit: true },
      { text: " at night." },
    ]);
  });

  it("stored markup comes back as plain text parts, never as markers", async () => {
    // protects: no HTML in, no HTML markers out — the parts are safe to render as text
    const table = await setup();
    const [row] = await table.search("cough", {
      filter: { id: 3 },
      controls: { $snippet: "body" },
    });
    expect(row.$snippet).toEqual([
      { text: "<b>Danger</b> & " },
      { text: "cough", hit: true },
      { text: " <script>alert(1)</script>" },
    ]);
    expect(row.$snippet.map((p: any) => p.text).join("")).not.toMatch(/[﷐-﷒]/);
  });

  it("a cut excerpt begins / ends with … ; size limits the words", async () => {
    // protects: the one ellipsis rule and the size
    const table = await setup();
    const [row] = await table.search("cough", {
      filter: { id: 2 },
      controls: { $snippet: "body:6" },
    });
    const parts = row.$snippet;
    expect(parts[0]).toEqual({ text: expect.stringMatching(/^…\S/) });
    expect(parts.at(-1)).toEqual({ text: expect.stringMatching(/\S…$/) });
    expect(parts.some((p: any) => p.hit && p.text === "cough")).toBe(true);
    const words = parts
      .map((p: any) => p.text)
      .join("")
      .replace(/…/g, "")
      .trim()
      .split(/\s+/);
    expect(words.length).toBe(6);
  });

  it("a field without a hit — matched elsewhere, or null — gives []", async () => {
    // protects: the no-hit rule (title-only match, missing body)
    const table = await setup();
    const rows = await table.search("cough", { filter: {}, controls: { $snippet: "body" } });
    const snippets = byId(rows);
    expect(snippets[4]).toEqual([]);
    expect(snippets[5]).toEqual([]);
    expect(snippets[1].length).toBeGreaterThan(0);
  });

  it("a nested field is addressed by its logical path", async () => {
    // protects: the logical → physical mapping of the snippet field
    const table = await setup();
    const [row] = await table.search("cough", {
      filter: { id: 5 },
      controls: { $snippet: "content.lead" },
    });
    expect(row.$snippet).toEqual([{ text: "a " }, { text: "cough", hit: true }, { text: " lead" }]);
  });

  it("works with a $select that leaves the field out, $rank: false, and searchWithCount", async () => {
    // protects: the excerpt does not need the field in the projection; every search path carries it
    const table = await setup();
    const rows = await table.search("cough", {
      filter: { id: 1 },
      controls: { $snippet: "body", $select: ["id"] },
    });
    expect(rows[0]).toEqual({ id: 1, $snippet: expect.any(Array) });
    expect(rows[0].$snippet.length).toBeGreaterThan(0);
    const unranked = await table.search("cough", {
      filter: {},
      controls: { $snippet: "body", $rank: false, $limit: 2 },
    });
    expect(unranked.map((r: any) => r.id)).toEqual([1, 2]);
    expect(unranked.every((r) => r.$snippet.length > 0)).toBe(true);
    const page = await table.searchWithCount("cough", {
      filter: {},
      controls: { $snippet: "body", $limit: 1 },
    });
    expect(page.count).toBe(5);
    expect(page.data).toHaveLength(1);
    expect(Array.isArray(page.data[0].$snippet)).toBe(true);
  });

  it("an exact-number hit has no text match: []", async () => {
    // protects: a whole-number term that matched an integer member only
    const table = await setup();
    const rows = await table.search("77", { filter: {}, controls: { $snippet: "body" } });
    expect(rows.map((r: any) => [r.id, r.$snippet])).toEqual([[6, []]]);
  });

  it("snippets only the returned page: one snippet() statement over the page's rowids", async () => {
    // protects: cost — never a snippet per match, only per returned row
    let recorder: Recorder | undefined;
    const table = await setup((d) => (recorder = new Recorder(d)));
    recorder!.statements.length = 0;
    const rows = await table.search("cough", {
      filter: {},
      controls: { $snippet: "body", $skip: 1, $limit: 2 },
    });
    expect(rows).toHaveLength(2);
    const snippetReads = recorder!.reads.filter((read) => read.sql.includes("snippet("));
    expect(snippetReads).toHaveLength(1);
    // the page's rowids travel as ONE JSON parameter, whatever the page size
    expect(snippetReads[0]!.sql).toMatch(/rowid IN \(SELECT value FROM json_each\(\?\)\)$/);
    expect(snippetReads[0]!.params).toHaveLength(6);
    expect(snippetReads[0]!.params.at(-1)).toMatch(/^\[\d+,\d+\]$/);
    // …and restrict the statement to those rows (not every match)
    expect(snippetReads[0]!.rows).toBe(2);
    // the page read itself never calls snippet()
    expect(
      recorder!.statements.filter((sql) => !sql.includes("snippet(")).join("\n"),
    ).not.toContain("snippet(");
  });

  it("a page larger than SQLite's bound-parameter limit (32766) gets its snippets", async () => {
    // protects: a large `$limit` never fails with "too many SQL variables"
    inner = new BetterSqlite3Driver(":memory:");
    const table = new AtscriptDbTable(fx.SnipArticle, new SqliteAdapter(inner));
    await table.ensureTable();
    await table.syncIndexes();
    const N = 33_000;
    const rows = Array.from({ length: N }, (_, i) => ({
      id: i + 1,
      title: "t",
      body: `note ${i} about a cough`,
      refNo: i + 1,
      content: { lead: "x" },
      note: "n",
      summary: "s",
    }));
    await table.insertMany(rows as any);
    const page = await table.search("cough", {
      filter: {},
      controls: { $snippet: "body:3", $limit: N, $select: ["id"] },
    });
    expect(page).toHaveLength(N);
    expect(page.every((row: any) => row.$snippet.some((part: any) => part.hit))).toBe(true);
  }, 60_000);

  it("another index's field is snippeted through that index", async () => {
    // protects: membership is checked against the index the search uses
    const table = await setup();
    const rows = await table.search(
      "cough",
      { filter: {}, controls: { $snippet: "summary" } },
      "snip_other",
    );
    expect(rows.map((r: any) => r.id)).toEqual([6]);
    expect(rows[0].$snippet[0]).toEqual({ text: "cough", hit: true });
  });

  describe("refusals", () => {
    it("a field that is not a text member of the index searched", async () => {
      // protects: no snippet of a field the index does not read (or of a number member)
      const table = await setup();
      for (const field of ["note", "refNo", "summary", "id"]) {
        const error = await rejection(
          table.search("cough", { filter: {}, controls: { $snippet: field } } as any),
        );
        expect(error.code).toBe("INVALID_QUERY");
        expect(error.errors[0]).toMatchObject({ path: "$snippet" });
        expect(error.message).toContain(`"${field}" is not a text field of search index "snip_ft"`);
      }
    });

    it("an index that does not exist: INVALID_QUERY at $index", async () => {
      // protects: no silent drop of $snippet when the index cannot be resolved
      const table = await setup();
      const error = await rejection(
        table.search("cough", { filter: {}, controls: { $snippet: "body" } }, "nope"),
      );
      expect(error.code).toBe("INVALID_QUERY");
      expect(error.errors[0]).toMatchObject({
        path: "$index",
        message: 'Search index "nope" not found',
      });
    });

    it("an unknown field answers like an unknown $select field", async () => {
      // protects: hidden / unknown fields share one answer
      const table = await setup();
      const error = await rejection(
        table.search("cough", { filter: {}, controls: { $snippet: "nope" } } as any),
      );
      expect(error.errors[0]).toMatchObject({ path: "nope", code: "UNKNOWN_FIELD" });
    });

    it("a malformed value or a size outside 1–64", async () => {
      // protects: the control's shape
      const table = await setup();
      for (const value of ["", "body:0", "body:65", "body:x", "body:1.5", ":5", 5]) {
        const error = await rejection(
          table.search("cough", { filter: {}, controls: { $snippet: value } } as any),
        );
        expect(error.code).toBe("INVALID_QUERY");
        expect(error.errors[0]!.path).toBe("$snippet");
      }
      const rows = await table.search("cough", {
        filter: { id: 2 },
        controls: { $snippet: "body:64" },
      });
      expect(rows[0].$snippet.length).toBeGreaterThan(0);
    });

    it("on any read but a text search, and with $count / $groupBy / aggregate()", async () => {
      // protects: $snippet belongs to the rows of a text search only
      const table = await setup();
      const reads = [
        table.findMany({ filter: {}, controls: { $snippet: "body" } } as any),
        table.findOne({ filter: {}, controls: { $snippet: "body" } } as any),
        table.count({ filter: {}, controls: { $snippet: "body" } } as any),
        table.search("cough", { filter: {}, controls: { $snippet: "body", $count: true } } as any),
        table.search("cough", {
          filter: {},
          controls: { $snippet: "body", $groupBy: ["title"] },
        } as any),
        table.aggregate({
          filter: {},
          controls: { $groupBy: ["title"], $search: "cough", $snippet: "body" },
        } as any),
        table.aggregate({ filter: {}, controls: { $groupBy: ["title"], $snippet: "body" } } as any),
      ];
      for (const read of reads) {
        const error = await rejection(read);
        expect(error.code).toBe("INVALID_QUERY");
        expect(error.errors[0]!.path).toBe("$snippet");
      }
    });
  });
});
