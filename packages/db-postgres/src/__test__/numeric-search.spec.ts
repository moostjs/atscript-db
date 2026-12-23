import { describe, it, expect, beforeAll } from "vite-plus/test";
import { AtscriptDbTable } from "@atscript/db";

import { PostgresAdapter } from "../postgres-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

// Integer members of a fulltext index (since 0.1.150): never part of the
// tsvector, matched by `= n` when the whole term is a whole number.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/numeric-search.as");
});

function setup(Type: unknown) {
  const driver = createMockDriver({ getResult: { cnt: "0" } });
  const adapter = new PostgresAdapter(driver);
  const table = new AtscriptDbTable(Type as any, adapter);
  table.getMetadata();
  return { driver, table, adapter };
}

const TS = `to_tsvector('english', coalesce("title", ''))`;

describe("PostgresAdapter — integer fulltext members", () => {
  it("DDL: the tsvector index holds the text members only", async () => {
    const { driver, table } = setup(fx.NsItem);
    await table.syncIndexes();
    const ddl = driver.calls.map((c) => c.sql).filter((s) => s.includes("USING gin"));
    expect(ddl).toHaveLength(1);
    expect(ddl[0]).toContain(`USING gin(${TS})`);
    expect(ddl[0]).not.toContain("ref_no");
    expect(ddl[0]).not.toContain("alt_no");
  });

  it("DDL: an integer-only index creates nothing", async () => {
    const { driver, table } = setup(fx.NsCode);
    await table.syncIndexes();
    expect(driver.calls.map((c) => c.sql).filter((s) => s.includes("gin"))).toEqual([]);
  });

  it("a whole-number term ORs exact equality into the text predicate", async () => {
    const { driver, table } = setup(fx.NsItem);
    await table.search("2946", { filter: { id: { $gt: 0 } } } as any);
    const call = driver.calls.find((c) => c.sql.includes("plainto_tsquery"))!;
    expect(call.sql).toContain(
      `"id" > CAST($1 AS BIGINT) AND (${TS} @@ plainto_tsquery('english', $2) OR "ref_no" = CAST($3 AS BIGINT) OR "alt_no" = CAST($4 AS BIGINT))`,
    );
    // Then the relevance order (no $sort): exact-number hits, ts_rank, the key.
    expect(call.params).toEqual([0, "2946", 2946, 2946, 2946, 2946, "2946"]);
  });

  it("a non-integer term keeps the text predicate only", async () => {
    const { driver, table } = setup(fx.NsItem);
    await table.search("quokka", {} as any);
    const call = driver.calls.find((c) => c.sql.includes("plainto_tsquery"))!;
    expect(call.sql).toContain(`WHERE ${TS} @@ plainto_tsquery('english', $1)`);
    expect(call.sql).not.toContain("BIGINT");
    expect(call.params).toEqual(["quokka", "quokka"]); // the second one ranks
  });

  it("an integer-only index matches by number and nothing else", async () => {
    const { driver, table } = setup(fx.NsCode);
    await table.search("4", {} as any);
    const hit = driver.calls.find((c) => c.sql.includes("BIGINT"))!;
    expect(hit.sql).toContain(`WHERE "id" = CAST($1 AS BIGINT)`);
    expect(hit.params).toEqual([4]);

    driver.calls.length = 0;
    await table.search("abc", {} as any);
    const miss = driver.calls.find((c) => c.method === "all")!;
    expect(miss.sql).toContain("WHERE 0=1");
  });

  it("aggregate $search and its $count use the same predicate", async () => {
    const { driver, table } = setup(fx.NsItem);
    await table.aggregate({
      filter: {},
      controls: {
        $groupBy: ["title"],
        $select: ["title", { $fn: "count", $field: "*", $as: "n" }],
        $search: "2946",
      },
    } as any);
    expect(driver.calls[0]!.sql).toContain(`OR "ref_no" = CAST($2 AS BIGINT)`);
  });

  it("searchWithCount counts with the numeric branch", async () => {
    const { driver, table } = setup(fx.NsItem);
    await table.searchWithCount("2946", {} as any);
    const count = driver.calls.find((c) => c.sql.includes("COUNT(*)"))!;
    expect(count.sql).toContain(`"ref_no" = CAST($2 AS BIGINT)`);
  });

  it("getSearchIndexes keeps the integer members in `fields` and describes them", () => {
    const { adapter } = setup(fx.NsItem);
    const [index] = adapter.getSearchIndexes();
    expect(index!.fields).toEqual(["title", "ref_no", "alt_no"]);
    expect(index!.description).toBe(
      "GIN tsvector index on title + exact number on ref_no + exact number on alt_no",
    );
  });

  it("$regex on an integer renders a cast to the decimal text", async () => {
    const { driver, table } = setup(fx.NsItem);
    await table.findMany({ filter: { ref_no: { $regex: "^29" } } } as any);
    const call = driver.calls.find((c) => c.sql.includes("~"))!;
    expect(call.sql).toContain(`CAST(CAST("ref_no" AS BIGINT) AS TEXT) ~ $1`);
    expect(call.params).toEqual(["^29"]);
  });

  it("$having: $regex on an integer aggregate renders the same cast over the aggregate", async () => {
    const { driver, table } = setup(fx.NsItem);
    const top = { $fn: "max", $field: "ref_no", $as: "top" };
    const $having = { top: { $regex: "/^29/i" } };
    await table.aggregate({
      filter: {},
      controls: { $groupBy: ["title"], $select: ["title", top], $having },
    } as any);
    expect(driver.calls[0]!.sql).toContain(
      `HAVING CAST(CAST(MAX("ref_no") AS BIGINT) AS TEXT) ~* $1`,
    );
    // the outer level of a two-level aggregate: a condition, and its own $having
    driver.calls.length = 0;
    await table.aggregate({
      filter: {},
      controls: {
        $from: { $groupBy: ["title"], $select: [top] },
        $select: [
          { $fn: "count", $field: "*", $where: { top: /^1/ }, $as: "n" },
          { $fn: "min", $field: "top", $as: "low" },
        ],
        $having: { low: /^2/ },
      },
    } as any);
    expect(driver.calls[0]!.sql).toContain(`(CAST(CAST("top" AS BIGINT) AS TEXT) ~ $1)`);
    expect(driver.calls[0]!.sql).toContain(`HAVING CAST(CAST(MIN("top") AS BIGINT) AS TEXT) ~ $2`);
  });
});

describe("PostgresAdapter — prefix integer members (@db.column.searchable 'prefix')", () => {
  // Why: the prefix member's arm is its range (BIGINT bounds), the exact member keeps `= n`,
  // and the rank puts both first.
  it("a digits-only term ORs the prefix range and the exact member, ranked first", async () => {
    const { driver, table } = setup(fx.NsPrefix);
    await table.search("180", {} as any);
    const call = driver.calls.find((c) => c.sql.includes("plainto_tsquery"))!;
    const arms = `"code" BETWEEN CAST($2 AS BIGINT) AND CAST($3 AS BIGINT) OR "ref_no" = CAST($4 AS BIGINT)`;
    expect(call.sql).toContain(`WHERE (${TS} @@ plainto_tsquery('english', $1) OR ${arms})`);
    expect(call.sql).toContain(
      `ORDER BY CASE WHEN "code" BETWEEN CAST($5 AS BIGINT) AND CAST($6 AS BIGINT) OR "ref_no" = CAST($7 AS BIGINT) THEN 0 ELSE 1 END, ts_rank(`,
    );
    expect(call.params).toEqual(["180", 18000, 18099, 180, 18000, 18099, 180, "180"]);
  });

  // Why: an integer-only index has no text arm — a term with no range matches nothing.
  it("an integer-only prefix index matches by ranges, and nothing for other terms", async () => {
    const { driver, table } = setup(fx.NsPrefixId);
    await table.search("4", {} as any);
    const hit = driver.calls.find((c) => c.sql.includes("BETWEEN"))!;
    expect(hit.sql).toContain(
      `WHERE ("id" = CAST($1 AS BIGINT) OR "id" BETWEEN CAST($2 AS BIGINT) AND CAST($3 AS BIGINT)`,
    );
    expect(hit.params?.slice(0, 5)).toEqual([4, 40, 49, 400, 499]);

    driver.calls.length = 0;
    await table.search("abc", {} as any);
    expect(driver.calls.find((c) => c.method === "all")!.sql).toContain("WHERE 0=1");
  });
});

describe("PostgresAdapter — integer operands on INTEGER / SMALLINT columns", () => {
  const whereOf = async (filter: Record<string, unknown>) => {
    const { driver, table } = setup(fx.NsIntKind);
    await table.findMany({ filter } as any);
    const call = driver.calls.find((c) => c.method === "all")!;
    return { sql: call.sql.slice(call.sql.indexOf(" WHERE ") + 7), params: call.params };
  };

  // Why: an untyped parameter takes an int4 / int2 column's type — a bound past its range
  // (the fallback's prefix ranges reach MAX_SAFE_INTEGER) would raise 22003.
  it("casts an integer operand on an INTEGER or SMALLINT column to BIGINT", async () => {
    const { sql, params } = await whereOf({
      id: { $gte: 0, $lte: Number.MAX_SAFE_INTEGER },
      small: { $in: [1, 100000] },
    });
    expect(sql).toBe(
      `"id" >= CAST($1 AS BIGINT) AND "id" <= CAST($2 AS BIGINT) AND "small" IN (CAST($3 AS BIGINT), CAST($4 AS BIGINT))`,
    );
    expect(params).toEqual([0, Number.MAX_SAFE_INTEGER, 1, 100000]);
  });

  // Why: only an integer operand on a narrow integer column changes; everything else binds as before
  // (a fractional operand never reaches an integer column: the core refuses it).
  it("keeps a BIGINT / float / text column and a null as they were", async () => {
    expect((await whereOf({ big: 10000000000 })).sql).toBe(`"big" = $1`);
    expect((await whereOf({ ratio: { $gte: 1 } })).sql).toBe(`"ratio" >= $1`);
    expect((await whereOf({ code: 123 })).sql).toBe(`"code" = $1`);
    expect((await whereOf({ small: null })).sql).toBe(`"small" IS NULL`);
  });

  // Why: the fallback's match-nothing fragment renders as a false predicate.
  it("an empty $or renders 0=1", async () => {
    expect((await whereOf({ $and: [{ id: { $gt: 0 } }, { $or: [] }] })).sql).toContain(
      `"id" > CAST($1 AS BIGINT) AND 0=1`,
    );
  });
});

describe("default text index", () => {
  it("is the first index with a text member, not an integer-only one declared first", () => {
    const { adapter } = setup(fx.NsIdsFirst);
    const infos = adapter.getSearchIndexes().filter((i) => i.type === "text");
    expect(infos).toHaveLength(2);
    expect(infos.filter((i) => i.isDefault).map((i) => i.fields)).toEqual([["title"]]);
  });
});
