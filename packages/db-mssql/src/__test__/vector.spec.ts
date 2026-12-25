import { describe, it, expect, beforeAll } from "vite-plus/test";

import { mapMssqlQueryError } from "../dialect";
import { liveTypeText } from "../sync/live-type";
import { vectorColumnType } from "../vector";
import { bindTable, caught, prepareFixtures, serverError } from "./test-utils";
import type { TMockDriverOptions } from "./test-utils";

// Vector search on SQL Server (rule 17): VECTOR(n) on a server with the type
// (2025, Azure SQL), JSON text on 2022 (not vector-searchable); an exact scan
// by VECTOR_DISTANCE whose distance becomes the shared `$score`.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/vector-score.as");
});

function setup(type: string, options?: TMockDriverOptions) {
  return bindTable(fx[type], options);
}

type Calls = { calls: Array<{ sql: string; method: string; params?: unknown[] }> };

/** The vector statements (page and count). */
const vectorCalls = (driver: Calls) =>
  driver.calls.filter((c) => c.sql.includes("VECTOR_DISTANCE"));
const page = (driver: Calls) => vectorCalls(driver).find((c) => !c.sql.includes("COUNT_BIG"))!;
const count = (driver: Calls) => vectorCalls(driver).find((c) => c.sql.includes("COUNT_BIG"))!;

const field = (table: any, path: string) =>
  table.fieldDescriptors.find((f: { path: string }) => f.path === path);

/** The distance source of a search of `table` by `fn` (no filter). */
const source = (table: string, fn: string) =>
  `(SELECT "t".*, VECTOR_DISTANCE('${fn}', "t"."embedding", CAST(? AS VECTOR(2))) AS "__atscript_distance" ` +
  `FROM "${table}" AS "t" WHERE 1=1) AS "t"`;

describe("vector column types", () => {
  it("VECTOR(n) on a server with the type, JSON text otherwise and while unknown", () => {
    expect(vectorColumnType(1536, { vectorType: true })).toBe("VECTOR(1536)");
    expect(vectorColumnType(1536, { vectorType: false })).toBe("NVARCHAR(MAX)");
    expect(vectorColumnType(1536, undefined)).toBe("NVARCHAR(MAX)");
  });

  it("typeMapper: a vector field by the server's facts", () => {
    const on = setup("VsNamed");
    expect(on.adapter.typeMapper(field(on.table, "about"))).toBe("VECTOR(2)");
    expect(on.adapter.typeMapper(field(on.table, "info.embedding"))).toBe("VECTOR(2)");
    const off = setup("VsNamed", { info: { vectorType: false } });
    expect(off.adapter.typeMapper(field(off.table, "about"))).toBe("NVARCHAR(MAX)");
    const unknown = setup("VsNamed", { unknownInfo: true });
    expect(unknown.adapter.typeMapper(field(unknown.table, "about"))).toBe("NVARCHAR(MAX)");
  });

  it("CREATE TABLE writes the type of the server it reads first", async () => {
    for (const [vectorType, type] of [
      [true, "VECTOR(2)"],
      [false, "NVARCHAR(MAX)"],
    ] as const) {
      const { driver, table } = setup("VsCos", { info: { vectorType } });
      await table.ensureTable();
      const create = driver.calls.find((c) => c.sql.includes("CREATE TABLE"))!;
      expect(create.sql).toContain(`"embedding" ${type} NOT NULL`);
    }
  });

  it("a live VECTOR column reads as VECTOR(n): 8 bytes of header, 4 per dimension", () => {
    const row = (maxLength: number) => ({
      type: "vector",
      baseType: "varbinary",
      udt: false,
      clr: false,
      maxLength,
      precision: 0,
      scale: 0,
    });
    expect(liveTypeText(row(20))).toBe("VECTOR(3)");
    expect(liveTypeText(row(6152))).toBe("VECTOR(1536)");
  });
});

describe("MssqlAdapter — vector search", () => {
  it("the page: VECTOR_DISTANCE over a cast parameter, closest first then the key; $score per metric", async () => {
    const cases: Array<[string, string, string, number, number]> = [
      ["VsCos", "vs_cos", "cosine", 0.5, 0.75], // 1 − cos: (1 + cos) / 2
      ["VsL2", "vs_l2", "euclidean", 1, 0.5], // straight-line: 1 / (1 + d)
      ["VsDot", "vs_dot", "dot", -0.8, 0.9], // −a·b: (1 + dot) / 2
    ];
    for (const [type, name, fn, distance, score] of cases) {
      const { driver, table } = setup(type, {
        all: [
          [
            "VECTOR_DISTANCE",
            [{ id: "a", title: "x", embedding: "[1,0]", __atscript_distance: distance }],
          ],
        ],
      });
      const rows = await table.vectorSearch([1, 0], { filter: { title: "x" }, controls: {} });
      expect(page(driver).sql).toBe(
        `SELECT * FROM (SELECT "t".*, VECTOR_DISTANCE('${fn}', "t"."embedding", CAST(? AS VECTOR(2))) AS "__atscript_distance" ` +
          `FROM "${name}" AS "t" WHERE "title" = ?) AS "t" WHERE "__atscript_distance" IS NOT NULL ` +
          `ORDER BY "__atscript_distance" ASC, "id" ASC OFFSET ? ROWS FETCH NEXT ? ROWS ONLY`,
      );
      expect(page(driver).params).toEqual(["[1,0]", "x", 0, 20]);
      expect(rows).toEqual([
        { id: "a", title: "x", embedding: [1, 0], $score: expect.closeTo(score, 12) },
      ]);
    }
  });

  it("the threshold caps the distance at its exact inverse per metric, per query or schema-level", async () => {
    const cases: Array<[string, string, string, number | undefined, number]> = [
      ["VsCos", "vs_cos", "cosine", 0.9, 0.2], // 2 (1 − s)
      ["VsL2", "vs_l2", "euclidean", 0.25, 3], // 1 / s − 1
      ["VsDot", "vs_dot", "dot", 0.75, -0.5], // 1 − 2s
      ["VsSchema", "vs_schema", "euclidean", undefined, 1 / 0.3 - 1], // @db.search.vector.threshold 0.3
    ];
    for (const [type, name, fn, $threshold, cap] of cases) {
      const { driver, table } = setup(type);
      await table.vectorSearchWithCount([1, 0], { filter: {}, controls: { $threshold } });
      expect(page(driver).sql).toContain(
        `WHERE "__atscript_distance" IS NOT NULL AND "__atscript_distance" <= ? ORDER BY`,
      );
      expect(page(driver).params![1]).toBeCloseTo(cap, 12);
      // the count: every row reaching the threshold
      expect(count(driver).sql).toBe(
        `SELECT COUNT_BIG(*) AS "cnt" FROM ${source(name, fn)} ` +
          `WHERE "__atscript_distance" IS NOT NULL AND "__atscript_distance" <= ?`,
      );
      expect(count(driver).params!.at(-1)).toBeCloseTo(cap, 12);
    }
  });

  it("a euclidean threshold at or below 0 caps nothing", async () => {
    const { driver, table } = setup("VsL2");
    await table.vectorSearch([0, 0], { filter: {}, controls: { $threshold: 0 } });
    expect(page(driver).sql).not.toContain(`"__atscript_distance" <=`);
  });

  it("limits: 20 by default, 1,000 with a $skip, else the page's own", async () => {
    for (const [controls, limit] of [
      [{}, 20],
      [{ $skip: 5 }, 1000],
      [{ $limit: 3, $skip: 5 }, 3],
    ] as const) {
      const { driver, table } = setup("VsCos");
      await table.vectorSearch([1, 0], { filter: {}, controls });
      expect(page(driver).params!.at(-1)).toBe(limit);
    }
  });

  it("$select keeps the distance, turned into $score; decimals read exactly", async () => {
    const { driver, table } = setup("VsCos", {
      all: [["VECTOR_DISTANCE", [{ title: "x", __atscript_distance: 0 }]]],
    });
    const rows = await table.vectorSearch([1, 0], {
      filter: {},
      controls: { $select: ["title"] },
    });
    expect(page(driver).sql).toMatch(/^SELECT "title", "__atscript_distance" FROM \(/);
    expect(rows).toEqual([{ title: "x", $score: 1 }]);

    const wide = setup("VsWide", {
      all: [
        [
          "VECTOR_DISTANCE",
          [{ id: 1, title: "w", price: 1.5, __as_d0: "1.50", __atscript_distance: 0 }],
        ],
      ],
    });
    const vector = Array.from({ length: 1536 }, () => 0.5);
    const [row] = await wide.table.vectorSearch(vector, { filter: {}, controls: {} });
    expect(page(wide.driver).sql).toContain(
      `SELECT *, CONVERT(VARCHAR(48), "price") AS "__as_d0" FROM (SELECT "t".*, VECTOR_DISTANCE('cosine', "t"."embedding", CAST(? AS VECTOR(1536)))`,
    );
    expect(row).toEqual({ id: 1, title: "w", price: "1.50", $score: 1 });
  });

  it("a renamed and a nested vector are searched by their columns, and listed by their paths", async () => {
    const { driver, table } = setup("VsNamed");
    for (const [index, distance] of [
      ["about", `VECTOR_DISTANCE('cosine', "t"."about_vector", CAST(? AS VECTOR(2)))`],
      [
        "info.embedding",
        `VECTOR_DISTANCE('euclidean', "t"."info__embedding", CAST(? AS VECTOR(2)))`,
      ],
    ] as const) {
      driver.calls.length = 0;
      await table.vectorSearchWithCount(index, [1, 0], { filter: {}, controls: {} });
      const searches = vectorCalls(driver);
      expect(searches).toHaveLength(2); // the page and its count
      for (const { sql } of searches) expect(sql).toContain(distance);
    }
    expect(table.getSearchIndexes()).toEqual([
      {
        name: "about",
        description: "VECTOR(2) on about, cosine, exact scan",
        type: "vector",
        fields: ["about"],
        isDefault: true,
      },
      {
        name: "info.embedding",
        description: "VECTOR(2) on info.embedding, euclidean, exact scan",
        type: "vector",
        fields: ["info.embedding"],
        isDefault: false,
      },
    ]);
  });

  it("vector-searchable on a server with the type, and while the server is not known", () => {
    expect(setup("VsCos").adapter.isVectorSearchable()).toBe(true);
    expect(setup("VsCos", { unknownInfo: true }).adapter.isVectorSearchable()).toBe(true);
    expect(setup("VsPlain").adapter.isVectorSearchable()).toBe(false);
  });

  it("SQL Server 2022: not vector-searchable, no vector index listed, a search refused (NOT_SUPPORTED)", async () => {
    const { driver, table, adapter } = setup("VsCos", { info: { vectorType: false } });
    expect(adapter.isVectorSearchable()).toBe(false);
    expect(table.getSearchIndexes()).toEqual([]);
    for (const run of [
      () => table.vectorSearch([1, 0], { filter: {}, controls: {} }),
      () => table.vectorSearchWithCount([1, 0], { filter: {}, controls: {} }),
    ]) {
      const error = await caught(run());
      expect(error.code).toBe("NOT_SUPPORTED");
      expect(error.errors).toEqual([
        { path: "$vector", message: "Vector search needs SQL Server 2025 or Azure SQL" },
      ]);
    }
    expect(vectorCalls(driver)).toEqual([]);
  });

  it("a table without a vector index, or an unknown index: INVALID_QUERY, whatever the server", async () => {
    for (const vectorType of [true, false]) {
      const plain = setup("VsPlain", { info: { vectorType } });
      await expect(
        plain.table.vectorSearch([1, 0], { filter: {}, controls: {} }),
      ).rejects.toMatchObject({
        code: "INVALID_QUERY",
        errors: [{ path: "$vector", message: "No vector index available" }],
      });
    }
    const named = setup("VsNamed");
    await expect(
      named.adapter.vectorSearch([1, 0], { filter: {}, controls: {} } as any, "nope"),
    ).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "$vector", message: 'Vector index "nope" not found' }],
    });
  });

  it("42204 (other dimensions), 42241 (beyond float32) and 13670 (no finite number) are INVALID_QUERY, also from a write; 13609 (malformed JSON anywhere) is not", async () => {
    expect(mapMssqlQueryError(serverError(42204, "bad vector"), false)).toMatchObject({
      code: "INVALID_QUERY",
    });
    expect(mapMssqlQueryError(serverError(42241, "out of range"), false)).toMatchObject({
      code: "INVALID_QUERY",
      errors: [
        {
          message: "Invalid vector: a value is beyond the 32-bit float range",
          details: "out of range",
        },
      ],
    });
    expect(mapMssqlQueryError(serverError(13670, "Null Not Supported"), false)).toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ message: "Invalid vector: every value must be a finite number" }],
    });
    expect(
      mapMssqlQueryError(serverError(13609, "JSON text is not properly formatted"), false),
    ).toBe(undefined);
    const { table } = setup("VsCos", {
      run: () => {
        throw serverError(42241, "Input JSON contains out-of-range values for float32.");
      },
    });
    const error = await caught(table.insertOne({ id: "a", title: "x", embedding: [1e39, 0] }));
    expect(error.code).toBe("INVALID_QUERY");
  });
});
