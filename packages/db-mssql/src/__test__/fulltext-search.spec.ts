import { describe, it, expect, beforeAll } from "vite-plus/test";

import { bindTable, caught, prepareFixtures, serverError } from "./test-utils";
import type { TMockDriverOptions } from "./test-utils";

// Text search over SQL Server's full-text index: the predicate, the ranked
// join, the order, the count and the grouped read share one predicate.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/fulltext.as");
});

function setup(type: string, options?: TMockDriverOptions) {
  return bindTable(fx[type], options);
}

const reads = (driver: { calls: Array<{ sql: string; method: string; params?: unknown[] }> }) =>
  driver.calls.filter((c) => c.sql.startsWith("SELECT") && !c.sql.includes("sys."));

const FT = `LEFT JOIN (SELECT "KEY" AS "__as_key", "RANK" AS "__as_rank" FROM CONTAINSTABLE`;

describe("MssqlAdapter — search", () => {
  it("a ranked page: CONTAINSTABLE joined on the key; integer arms first, then rank, then the key", async () => {
    const { driver, table } = setup("FtNumbers");
    await table.search("2946", { controls: { $select: ["id"], $limit: 20 } } as any);
    const [call] = reads(driver);
    expect(call!.sql).toBe(
      `SELECT "id" FROM "ft_numbers" ${FT}("ft_numbers", ("title"), ?, LANGUAGE 1033)) AS "__as_ft" ON "__as_ft"."__as_key" = "ft_numbers"."id" ` +
        `WHERE (CONTAINS(("title"), ?, LANGUAGE 1033) OR "refNo" = ? OR "altRefNo" = ?) ` +
        `ORDER BY CASE WHEN "refNo" = ? OR "altRefNo" = ? THEN 0 ELSE 1 END, "__as_ft"."__as_rank" DESC, "id" ASC ` +
        `OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
    );
    expect(call!.params).toEqual(['"2946"', '"2946"', 2946, 2946, 2946, 2946, 0, 20]);
  });

  it("the filter is AND-ed; a decimal column is read exactly; the join's columns are removed", async () => {
    const { driver, table } = setup("FtNumbers", {
      all: [
        [
          "CONTAINSTABLE",
          [
            {
              id: 1,
              title: "x",
              refNo: 1,
              price: 1.5,
              __as_d0: "1.50",
              __as_key: 1,
              __as_rank: 48,
            },
          ],
        ],
      ],
    });
    const rows = await table.search("payment", { filter: { id: { $gt: 0 } }, controls: {} } as any);
    const [call] = reads(driver);
    expect(call!.sql).toContain(
      `SELECT *, CONVERT(VARCHAR(48), "price") AS "__as_d0" FROM "ft_numbers" ${FT}`,
    );
    expect(call!.sql).toContain(
      `WHERE "id" > ? AND CONTAINS(("title"), ?, LANGUAGE 1033) ORDER BY`,
    );
    expect(call!.params?.slice(0, 3)).toEqual(['"payment"', 0, '"payment"']);
    expect(rows).toEqual([{ id: 1, title: "x", refNo: 1, price: "1.50" }]);
  });

  it("$sort: no join, the sort orders", async () => {
    const { driver, table } = setup("FtPlain");
    await table.search("fox", { controls: { $sort: { id: -1 } } } as any);
    const [call] = reads(driver);
    expect(call!.sql).toBe(
      `SELECT * FROM "ft_plain" WHERE CONTAINS(("title", "body"), ?, LANGUAGE 1033) ORDER BY "id" DESC`,
    );
  });

  it("$rank: false: no join, key order", async () => {
    const { driver, table } = setup("FtPlain");
    await table.search("fox", { controls: { $rank: false } } as any);
    const [call] = reads(driver);
    expect(call!.sql).not.toContain("CONTAINSTABLE");
    expect(call!.sql).toContain(`ORDER BY "id" ASC`);
  });

  it('"all": one CONTAINS per group, AND-ed; the rank ORs them all', async () => {
    const { driver, table } = setup("FtAll", {
      all: [["sys.fulltext_system_stopwords", [{ w: "the" }]]],
    });
    await table.search("the quick|fast fox", { controls: {} } as any);
    const [call] = reads(driver);
    expect(call!.sql).toContain(
      `WHERE (CONTAINS(("title", "body"), ?, LANGUAGE 1033) AND CONTAINS(("title", "body"), ?, LANGUAGE 1033))`,
    );
    expect(call!.params?.slice(0, 3)).toEqual([
      '"quick" OR "fast" OR "fox"',
      '("quick" OR "fast")',
      '"fox"',
    ]);
    // the stop words of the index's language, read once per driver
    await table.search("the fox", { controls: {} } as any);
    const stop = driver.calls.filter((c) => c.sql.includes("sys.fulltext_system_stopwords"));
    expect(stop).toHaveLength(1);
    expect(stop[0]!.params).toEqual([1033]);
  });

  it("a language: word forms and its LANGUAGE; none: as written, no stop words read", async () => {
    const english = setup("FtEnglish");
    await english.table.search("run", { controls: {} } as any);
    expect(reads(english.driver)[0]!.params?.[0]).toBe('FORMSOF(INFLECTIONAL, "run")');
    const russian = setup("FtRuNotes", { all: [["sys.fulltext_languages", [{ lcid: 1049 }]]] });
    await russian.table.search("кашель сухой", { controls: {} } as any);
    expect(reads(russian.driver)[0]!.sql).toContain("LANGUAGE 1049");
    const none = setup("FtNotes");
    await none.table.search("the leaf", { controls: {} } as any);
    expect(reads(none.driver)[0]!.sql).toContain("LANGUAGE 0");
    expect(none.driver.calls.some((c) => c.sql.includes("stopwords"))).toBe(false);
  });

  it("a language the server lacks searches neutral", async () => {
    const { driver, table } = setup("FtFinnish", {
      all: [["sys.fulltext_languages", [{ lcid: 1033 }, { lcid: 0 }]]],
    });
    await table.search("talo", { controls: {} } as any);
    const [call] = reads(driver);
    expect(call!.sql).toContain("LANGUAGE 0");
    expect(call!.params?.[0]).toBe('"talo"');
  });

  it("an index of integer members only: arms only, nothing for a term that is no number", async () => {
    const { driver, table } = setup("FtCodes");
    await table.search("42", { controls: {} } as any);
    await table.search("abc", { controls: {} } as any);
    const [number, text] = reads(driver);
    expect(number!.sql).toBe(`SELECT * FROM "ft_codes" WHERE "id" = ? ORDER BY "id" ASC`);
    expect(text!.sql).toContain(`WHERE 0=1 ORDER BY "id" ASC`);
  });

  it("a term of no word matches nothing; an empty term reads nothing", async () => {
    const { driver, table } = setup("FtPlain");
    await table.search("|", { controls: {} } as any);
    expect(reads(driver)[0]!.sql).toContain(`FROM "ft_plain" WHERE 0=1 ORDER BY "id" ASC`);
    const before = driver.calls.length;
    expect(await table.getAdapter().search("  ", { filter: {}, controls: {} } as any)).toEqual([]);
    expect(driver.calls.length).toBe(before);
  });

  it("searchWithCount: the page and COUNT_BIG with the same predicate", async () => {
    const { driver, table } = setup("FtPlain", { all: [["COUNT_BIG(*)", [{ cnt: 3 }]]] });
    const result = await table.searchWithCount("fox", { controls: { $limit: 2 } } as any);
    expect(result.count).toBe(3);
    const count = reads(driver).find((c) => c.sql.includes("COUNT_BIG"))!;
    expect(count.sql).toBe(
      `SELECT COUNT_BIG(*) AS "cnt" FROM "ft_plain" WHERE CONTAINS(("title", "body"), ?, LANGUAGE 1033)`,
    );
    expect(count.params).toEqual(['"fox"']);
  });

  it("a grouped $search reads the search predicate, with no rank join", async () => {
    const { driver, table } = setup("FtNumbers");
    await table.aggregate({
      controls: {
        $search: "fox",
        $groupBy: ["refNo"],
        $select: ["refNo", { $fn: "count", $field: "*", $as: "n" }],
      },
    } as any);
    await table.aggregate({
      controls: { $search: "fox", $count: true, $groupBy: ["refNo"] },
    } as any);
    const [rows, count] = reads(driver);
    for (const call of [rows!, count!]) {
      expect(call.sql).toContain(`WHERE CONTAINS(("title"), ?, LANGUAGE 1033)`);
      expect(call.sql).not.toContain("CONTAINSTABLE");
    }
  });

  it("an unknown index name: the shared not-found error", async () => {
    const { table } = setup("FtPlain");
    const error = await caught(table.search("fox", { controls: {} } as any, "nope"));
    expect(error.code).toBe("INVALID_QUERY");
    expect(error.errors[0]).toMatchObject({
      path: "$index",
      message: 'Search index "nope" not found',
    });
  });

  it("7601 (no full-text index yet): NOT_SUPPORTED at $search", async () => {
    const { table } = setup("FtPlain", {
      answer: (sql) => {
        if (sql.includes("CONTAINS")) {
          throw serverError(
            7601,
            "Cannot use a CONTAINS or FREETEXT predicate on table or indexed view 'ft_plain' because it is not full-text indexed.",
          );
        }
        return undefined;
      },
    });
    const error = await caught(table.search("fox", { controls: {} } as any));
    expect(error.code).toBe("NOT_SUPPORTED");
    expect(error.errors[0]).toMatchObject({
      path: "$search",
      message: 'The full-text index of "ft_plain" is missing — run schema sync',
    });
  });

  it("a server without Full-Text Search: no text index listed, a search refused", async () => {
    const without = setup("FtPlain", { info: { fullTextInstalled: false } });
    expect(without.table.getSearchIndexes()).toEqual([]);
    expect(without.table.isSearchable()).toBe(false);
    const error = await caught(
      without.table.getAdapter().search("fox", { filter: {}, controls: {} } as any),
    );
    expect(error.errors[0]).toMatchObject({
      path: "$search",
      message: "Full-Text Search is not installed on this SQL Server",
    });
    // not known yet: assumed installed
    const unknown = setup("FtPlain", { info: { fullTextInstalled: false }, unknownInfo: true });
    expect(unknown.table.isSearchable()).toBe(true);
  });
});

describe("MssqlAdapter — getSearchIndexes", () => {
  it("one text entry per group, the declared name first, the key as an alias", () => {
    const { table } = setup("FtNumbers");
    expect(table.getSearchIndexes()).toEqual([
      {
        name: "ft_numbers_ft",
        aliases: ["atscript__fulltext__ft_numbers_ft"],
        description: "full-text index on title + exact number on refNo + exact number on altRefNo",
        type: "text",
        fields: ["title", "refNo", "altRefNo"],
        isDefault: true,
      },
    ]);
  });

  it("an index of integer members only is listed (matched by number)", () => {
    expect(
      setup("FtCodes")
        .table.getSearchIndexes()
        .map((i) => i.description),
    ).toEqual(["exact number on id"]);
  });

  it("none for a key of two columns: the @db.column.searchable fallback answers (rule 16)", () => {
    const { table } = setup("FtPairs");
    expect(table.getSearchIndexes()).toEqual([]);
    expect(table.isSearchable()).toBe(false);
  });
});
