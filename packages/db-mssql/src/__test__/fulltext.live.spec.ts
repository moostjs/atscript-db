import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace, TIndexChange } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { TSyncResult } from "@atscript/db/sync";

import { LIVE_FULLTEXT_SQL, liveFullText } from "../fulltext/plan";
import type { MssqlDriver } from "../driver/mssql-driver";
import type { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 240_000 });

// SQL Server's full-text search (rule 16): the one full-text index per table,
// its sync and release around structural steps, and the searches of as-test
// 160, 164 and 182. Rows are searchable once the index has taken them in
// (`waitForSearchIndex`).

const noop = () => undefined;
const quietLogger = { error: noop, log: noop, info: noop, debug: noop, warn: noop };

const SEARCH_DB = "atscript_p5_fulltext_search";
const SYNC_DB = "atscript_p5_fulltext_sync";
const reachable = await mssqlReachable();

let fx: Record<string, any>;

const ROWS = [
  { id: 1, title: "Running shoes", body: "Lightweight trainers for the trail" },
  { id: 2, title: "Runs and walks", body: "A weekly club for runners" },
  { id: 3, title: "Quick brown fox", body: "The fox jumps over the lazy dog" },
  { id: 4, title: "Quick start", body: "An ox and a cart" },
  { id: 5, title: "Книги о беге", body: "Новые книги для бегунов" },
  { id: 6, title: "Книга года", body: "Лучшая книга сезона" },
  { id: 7, title: "Fox den", body: "Night animals" },
];
const NOTE_ROWS = [
  { id: 1, title: "Garden", body: "A green leaf on the branch" },
  { id: 2, title: "Green notes", body: "Fallen leaves in autumn" },
  { id: 3, title: "Single", body: "One leaf alone" },
  { id: 4, title: "Other", body: "Nothing related here" },
];
const RU_ROWS = [
  { id: 1, body: "сухой кашель" },
  { id: 2, body: "сухого кашля нет" },
  { id: 3, body: "кашель влажный" },
  { id: 4, body: "насморк и чихание" },
];
const NUMBER_ROWS = [
  { id: 1, title: "quokka login", refNo: 29461277, altRefNo: 700, price: "1.5", rank: 9 },
  { id: 2, title: "payment 2946 timeout", refNo: 15, altRefNo: 29460, price: "2", rank: 8 },
  { id: 3, title: "settings", refNo: 2946, price: "3.25" },
  { id: 4, title: "export", refNo: -2946, altRefNo: 12 },
  { id: 6, title: "quokka sync", refNo: 4242, altRefNo: 2946 },
];

describe.skipIf(!reachable)("[mssql live] full-text search", () => {
  let space: DbSpace;
  const table = (type: string) => space.getTable(fx[type]) as any;
  const adapter = (type: string) => table(type).getAdapter() as MssqlAdapter;
  /** Matching ids, sorted. */
  const ids = async (type: string, text: string, index?: string) =>
    ((await table(type).search(text, { controls: { $select: ["id"] } }, index)) as any[])
      .map((r) => r.id as number)
      .toSorted((a, b) => a - b);
  /** Matching ids in relevance order. */
  const ranked = async (type: string, text: string) =>
    ((await table(type).search(text, { controls: { $select: ["id"] } })) as any[]).map(
      (r) => r.id as number,
    );

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/fulltext.as");
    ({ space } = await openMssqlSpace(SEARCH_DB));
    const types = [
      "FtPlain",
      "FtEnglish",
      "FtRussian",
      "FtNone",
      "FtAll",
      "FtAny",
      "FtNotes",
      "FtRuNotes",
      "FtNumbers",
      "FtCodes",
      "FtPairs",
    ];
    const result = await new SchemaSync(space).run(types.map((t) => fx[t]));
    expect(result.entries.filter((e) => e.status === "error")).toEqual([]);
    for (const t of ["FtPlain", "FtEnglish", "FtRussian", "FtNone", "FtAll", "FtAny"]) {
      await table(t).insertMany(ROWS);
    }
    await table("FtNotes").insertMany(NOTE_ROWS);
    await table("FtRuNotes").insertMany(RU_ROWS);
    await table("FtNumbers").insertMany(NUMBER_ROWS);
    await table("FtCodes").insertMany([1, 4, 40, 7].map((id) => ({ id, label: `code ${id}` })));
    await table("FtPairs").insertMany([{ tenant: 1, code: 1, title: "red fox" }]);
    for (const t of types) await adapter(t).waitForSearchIndex();
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(SEARCH_DB);
  });

  it("languages: word forms where a language is set, words as written without one (164.1–164.4)", async () => {
    expect(await ids("FtEnglish", "run")).toEqual([1, 2]);
    expect(await ids("FtEnglish", "running")).toEqual([1, 2]);
    expect(await ids("FtEnglish", "книга")).toEqual([6]);
    expect(await ids("FtPlain", "run")).toEqual([]);
    expect(await ids("FtPlain", "running")).toEqual([1]);
    expect(await ids("FtRussian", "книга")).toEqual([5, 6]);
    expect(await ids("FtRussian", "книги")).toEqual([5, 6]);
    expect(await ids("FtNone", "run")).toEqual([]);
    expect(await ids("FtNone", "running")).toEqual([1]);
    // `none`: no stop list, `the` is a word; English: a stop word
    expect(await ids("FtNone", "the")).toEqual([1, 3]);
    expect(await ids("FtEnglish", "the")).toEqual([]);
  });

  it('match: "all" every group, "any" and the default any; the best match first (164.5, 164.6)', async () => {
    expect(await ids("FtAll", "quick fox")).toEqual([3]);
    expect(await ids("FtAny", "quick fox")).toEqual([3, 4, 7]);
    expect(await ids("FtPlain", "quick fox")).toEqual([3, 4, 7]);
    expect((await ranked("FtAny", "quick fox"))[0]).toBe(3);
    // a stop word under "all" is left out instead of matching nothing
    expect(await ids("FtAll", "the quick fox")).toEqual([3]);
    expect(await ids("FtAll", "the fox")).toEqual([3, 7]);
    expect(await ids("FtAll", "the of")).toEqual([]);
  });

  it("groups of alternatives across columns (182.3–182.9)", async () => {
    expect(await ids("FtNotes", "leaf green")).toEqual([1]);
    expect(await ids("FtNotes", "leaves green")).toEqual([2]);
    // row 2: the form in its body, `green` in its title
    expect(await ids("FtNotes", "leaf|leaves green")).toEqual([1, 2]);
    expect(await ids("FtNotes", "LEAF|Leaves GREEN")).toEqual([1, 2]);
    expect(await ids("FtNotes", "leaf|leaves|green")).toEqual([1, 2, 3]);
    expect(await ids("FtNotes", "leaf|leaves green|zebra")).toEqual([1, 2]);
    expect(await ids("FtNotes", "leaf|leaves zebra|lemon")).toEqual([]);
    expect(await ids("FtNotes", "leaf* gree*")).toEqual([1]);
    expect(await ids("FtNotes", "leav* gree*")).toEqual([2]);
    expect(await ids("FtNotes", "leaf*|leav* gree*")).toEqual([1, 2]);
    expect(await ids("FtNotes", "leaf|leav* green")).toEqual([1, 2]);
    expect(await ids("FtNotes", '"green leaf"|"fallen leaves"')).toEqual([1, 2]);
    expect(await ids("FtNotes", '"leaf|leaves"')).toEqual([]);
    expect(await ids("FtNotes", "leaf| green")).toEqual([1, 2, 3]);
    for (const term of ["|", "||", " | "]) expect(await ids("FtNotes", term), term).toEqual([]);
    // Russian word forms in a group
    expect(await ids("FtRuNotes", "кашель сухой")).toEqual([1, 2]);
    expect(await ids("FtRuNotes", "кашел*|кашл* сух*")).toEqual([1, 2]);
  });

  it("odd terms are text: never a server error", async () => {
    for (const term of [
      "AND",
      "NOT fox",
      "fox AND",
      "NEAR((fox, den))",
      "x~y",
      "&!",
      "'",
      '"',
      '""',
      '"fox',
      'fo"x',
      "(",
      "fox)",
      "-",
      "*",
      "**fox",
      "quick*fox",
      "fox OR",
      "%_[",
      "  ",
    ]) {
      await expect(ids("FtAll", term), term).resolves.toBeInstanceOf(Array);
      await expect(ids("FtAny", term), term).resolves.toBeInstanceOf(Array);
    }
    expect(await ids("FtAny", "NOT fox")).toEqual([3, 7]);
  });

  it("numbers: integer members exact and ranked first; the text reads numbers as numbers (160)", async () => {
    expect(await ranked("FtNumbers", "2946")).toEqual([3, 6, 2]);
    expect(await ids("FtNumbers", "02946")).toEqual([2]);
    expect(await ids("FtNumbers", "2946.0")).toEqual([2]);
    expect(await ids("FtNumbers", "-2946")).toEqual([4]);
    expect(await ids("FtNumbers", "quokka")).toEqual([1, 6]);
    expect(await ids("FtCodes", "4")).toEqual([4]);
    expect(await ids("FtCodes", "quokka")).toEqual([]);
    // $rank: false: the key order; $sort orders
    const unranked = await table("FtNumbers").search("2946", {
      controls: { $select: ["id"], $rank: false },
    });
    expect(unranked.map((r: any) => r.id)).toEqual([2, 3, 6]);
    const sorted = await table("FtNumbers").search("2946", {
      controls: { $select: ["id"], $sort: { id: -1 } },
    });
    expect(sorted.map((r: any) => r.id)).toEqual([6, 3, 2]);
  });

  it("a search row equals a plain read: exact decimals, a column named rank, no join columns", async () => {
    const [row] = await table("FtNumbers").search("payment", { controls: {} });
    expect(row).toEqual(await table("FtNumbers").findById(2));
    expect(row.price).toBe("2.00");
    expect(row.rank).toBe(8);
    expect(Object.keys(row).some((k) => k.startsWith("__as_"))).toBe(false);
  });

  it("count, page and grouped reads agree", async () => {
    const { data, count } = await table("FtAny").searchWithCount("quick fox", {
      controls: { $limit: 2, $select: ["id"] },
    });
    expect([data.length, count]).toEqual([2, 3]);
    const groups = await table("FtNumbers").aggregate({
      controls: { $search: "2946", $groupBy: ["id"], $select: ["id"], $sort: { id: 1 } },
    });
    expect(groups.map((g: any) => g.id)).toEqual([2, 3, 6]);
    const counted = await table("FtNumbers").aggregate({
      controls: { $search: "2946", $groupBy: ["id"], $count: true },
    });
    expect(counted).toEqual([{ count: 3 }]);
  });

  it("a key of two columns has no full-text index: not natively searchable (rule 16)", async () => {
    expect(table("FtPairs").isSearchable()).toBe(false);
    const live = await adapter("FtPairs")["driver"].all(LIVE_FULLTEXT_SQL, ['"ft_pairs"']);
    expect(live).toEqual([]);
    await expect(
      adapter("FtPairs").waitForSearchIndex({ timeoutMs: 1000 }),
    ).resolves.toBeUndefined();
  });

  it("waitForSearchIndex: a fresh row is found once it resolves; an update is found by its new words", async () => {
    await table("FtAny").insertOne({ id: 8, title: "zebra crossing", body: "stripes" });
    await adapter("FtAny").waitForSearchIndex();
    expect(await ids("FtAny", "zebra")).toEqual([8]);
    await table("FtAny").updateOne({ id: 8, title: "giraffe crossing" });
    await adapter("FtAny").waitForSearchIndex();
    expect(await ids("FtAny", "zebra")).toEqual([]);
    expect(await ids("FtAny", "giraffe")).toEqual([8]);
    await table("FtAny").deleteOne(8);
  });
});

/** The full-text index changes a sync reported. */
const fullText = (r: { entries: ReadonlyArray<{ indexChanges: TIndexChange[] }> }) =>
  r.entries.flatMap((e) =>
    e.indexChanges.filter((c) => c.name === "atscript__fulltext").map((c) => c.action),
  );

/** A sync that went through. */
const ok = (r: TSyncResult) => {
  expect([r.status, r.entries.flatMap((e) => e.errors ?? [])]).toEqual(["synced", []]);
  return r;
};

describe.skipIf(!reachable)("[mssql live] full-text index sync", () => {
  let space: DbSpace;
  let driver: MssqlDriver;
  const table = (type: string) => space.getTable(fx[type]) as any;
  const sync = (type: string, opts: { force?: boolean } = {}) =>
    new SchemaSync(space).run([fx[type]], { ...opts, onError: "silent" });
  const live = async (name = "ft_docs") =>
    liveFullText(await driver.all(LIVE_FULLTEXT_SQL, [`"${name}"`]));
  const ids = async (type: string, text: string) => {
    await (table(type).getAdapter() as MssqlAdapter).waitForSearchIndex();
    return ((await table(type).search(text, { controls: { $select: ["id"] } })) as any[])
      .map((r) => r.id as number)
      .toSorted((a, b) => a - b);
  };

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/fulltext.as");
    ({ space, driver } = await openMssqlSpace(SYNC_DB));
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(SYNC_DB);
  });

  it("create; a forced re-sync changes nothing; a language rebuilds; match changes nothing", async () => {
    ok(await sync("FtDoc"));
    expect((await live())?.definition).toBe("body:1033,title:1033|SYSTEM");
    await table("FtDoc").insertMany([
      { id: 1, title: "red fox", body: "trail" },
      { id: 2, title: "Книги", body: "новые книги" },
    ]);
    expect(fullText(await sync("FtDoc", { force: true }))).toEqual([]);

    expect((await sync("FtDocAll")).status).toBe("up-to-date");
    expect(fullText(await sync("FtDocAll", { force: true }))).toEqual([]);

    expect(fullText(ok(await sync("FtDocRussian")))).toEqual(["rebuild"]);
    expect((await live())?.definition).toBe("body:1049,title:1049|SYSTEM");
    expect(fullText(await sync("FtDocRussian", { force: true }))).toEqual([]);
    expect(await ids("FtDocRussian", "книга")).toEqual([2]);

    expect(fullText(ok(await sync("FtDoc")))).toEqual(["rebuild"]);
    expect((await live())?.definition).toBe("body:1033,title:1033|SYSTEM");
  });

  it("a removed group drops the index; adding it back adds it", async () => {
    expect(fullText(ok(await sync("FtDocUnindexed")))).toEqual(["drop"]);
    expect(await live()).toBeUndefined();
    expect(fullText(ok(await sync("FtDoc")))).toEqual(["add"]);
    expect(await ids("FtDoc", "fox")).toEqual([1]);
  });

  // the index is lifted around the step like any dependant: re-created as it was, no index change
  it("a type change of an indexed column releases the index; sync re-creates it as it was", async () => {
    const plan = await new SchemaSync(space).plan([fx.FtDocShortTitle]);
    const result = ok(await sync("FtDocShortTitle"));
    expect(fullText(result)).toEqual([]);
    expect(result.entries[0]!.indexChanges).toEqual(plan.entries[0]!.indexChanges);
    expect((await live())?.definition).toBe("body:1033,title:1033|SYSTEM");
    expect(await ids("FtDocShortTitle", "fox")).toEqual([1]);
    expect(fullText(ok(await sync("FtDoc")))).toEqual([]);
    expect((await live())?.definition).toBe("body:1033,title:1033|SYSTEM");
  });

  it("a member that joins a plain index (its key length) releases the index too", async () => {
    const plan = await new SchemaSync(space).plan([fx.FtDocTitleIndexed]);
    const result = ok(await sync("FtDocTitleIndexed"));
    expect(result.entries[0]!.indexChanges).toEqual(plan.entries[0]!.indexChanges);
    expect(fullText(result)).toEqual([]);
    expect((await live())?.definition).toBe("body:1033,title:1033|SYSTEM");
    expect(await ids("FtDocTitleIndexed", "fox")).toEqual([1]);
    expect(fullText(ok(await sync("FtDoc")))).toEqual([]);
    expect(await ids("FtDoc", "fox")).toEqual([1]);
  });

  it("a dropped indexed column (E.54) releases the index; writes and searches go on", async () => {
    const plan = await new SchemaSync(space).plan([fx.FtDocNoBody]);
    expect(fullText(plan)).toEqual(["rebuild"]);
    const result = ok(await sync("FtDocNoBody"));
    expect(fullText(result)).toEqual(["rebuild"]);
    expect((await live())?.columns).toEqual(["title"]);
    await table("FtDocNoBody").insertOne({ id: 3, title: "green hen" });
    expect(await ids("FtDocNoBody", "green")).toEqual([3]);
    expect(fullText(ok(await sync("FtDoc")))).toEqual(["rebuild"]);
  });

  it("renamed table and column: the index follows, nothing to rebuild", async () => {
    const result = ok(await sync("FtPage"));
    expect(fullText(result)).toEqual([]);
    expect((await live("ft_pages"))?.columns).toEqual(["body", "heading"]);
    expect(await ids("FtPage", "fox")).toEqual([1]);
    expect(fullText(await sync("FtPage", { force: true }))).toEqual([]);
  });

  it("Finnish: indexed in Finnish where the server has it, else neutral with a warning", async () => {
    const warnings: string[] = [];
    const logger = { ...quietLogger, warn: (m: unknown) => void warnings.push(String(m)) };
    space.get(fx.FtFinnish, logger as any);
    ok(await new SchemaSync(space).run([fx.FtFinnish], { onError: "silent" }));
    const languages = new Set(
      (await driver.all<{ lcid: number }>(`SELECT "lcid" FROM sys.fulltext_languages`)).map(
        (r) => r.lcid,
      ),
    );
    const finnish = languages.has(1035);
    expect((await live("ft_finnish"))?.definition).toBe(
      finnish ? "title:1035|SYSTEM" : "title:0|SYSTEM",
    );
    expect(warnings.filter((w) => w.includes("ft_finnish_ft"))).toEqual(
      finnish
        ? []
        : [
            '[atscript/db-mssql] fulltext index "ft_finnish_ft": this SQL Server has no finnish word breaker (LCID 1035) — its fields are indexed without a language (no word forms)',
          ],
    );
    await table("FtFinnish").insertOne({ id: 1, title: "talossa" });
    expect(await ids("FtFinnish", "talossa")).toEqual([1]);
  });

  it("a type change of the key releases the index (its key index is the primary key's)", async () => {
    ok(await sync("FtDoc"));
    await table("FtDoc").insertMany([{ id: 1, title: "red fox" }]);
    const result = ok(await sync("FtDocLongKey"));
    expect(fullText(result)).toEqual([]);
    expect(await live()).toMatchObject({ key: "id", definition: "body:1033,title:1033|SYSTEM" });
    // (a long key reads as its exact text)
    expect(await ids("FtDocLongKey", "fox")).toEqual(["1"]);
  });
});
