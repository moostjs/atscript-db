import { describe, it, expect, beforeAll, beforeEach } from "vite-plus/test";
import type { AggregateExpr, AggregateQuery } from "@uniqu/core";

import { UniquSelect } from "../query/uniqu-select";
import { AtscriptDbTable } from "../table/db-table";
import { DbError } from "../db-error";
import { assertAggregateFn, resolveAlias } from "../agg";
import { ALL_AGGREGATE_FNS } from "../query/aggregate-fns";
import { normalizeComputedSelect, resolveCalendarBuckets } from "../query/buckets";

import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

let AggOrders: any;
let PlainEvents: any;
let IndexedMetrics: any;
let AggPages: any;

beforeAll(async () => {
  await prepareFixtures();
  const aggModule = await import("./fixtures/agg-orders.as");
  AggOrders = aggModule.AggOrders;
  PlainEvents = aggModule.PlainEvents;
  IndexedMetrics = aggModule.IndexedMetrics;
  AggPages = aggModule.AggPages;
});

// ── UniquSelect ──────────────────────────────────────────────────────────────

describe("UniquSelect with AggregateExpr", () => {
  const mixedSelect: Array<string | AggregateExpr> = [
    "currency",
    { $fn: "sum", $field: "amount", $as: "total" },
    "status",
    { $fn: "count", $field: "*", $as: "cnt" },
  ];

  it("asArray returns only string field names", () => {
    const sel = new UniquSelect(mixedSelect as any);
    expect(sel.asArray).toEqual(["currency", "status"]);
  });

  it("aggregates returns only AggregateExpr objects", () => {
    const sel = new UniquSelect(mixedSelect as any);
    expect(sel.aggregates).toEqual([
      { $fn: "sum", $field: "amount", $as: "total" },
      { $fn: "count", $field: "*", $as: "cnt" },
    ]);
  });

  it("hasAggregates returns true when aggregates present", () => {
    const sel = new UniquSelect(mixedSelect as any);
    expect(sel.hasAggregates).toBe(true);
  });

  it("hasAggregates returns false for plain string array", () => {
    const sel = new UniquSelect(["a", "b"] as any);
    expect(sel.hasAggregates).toBe(false);
  });

  it("aggregates returns undefined for object form", () => {
    const sel = new UniquSelect({ a: 1, b: 1 } as any);
    expect(sel.aggregates).toBeUndefined();
    expect(sel.hasAggregates).toBe(false);
  });

  it("asProjection ignores AggregateExpr in array form", () => {
    const sel = new UniquSelect(mixedSelect as any);
    expect(sel.asProjection).toEqual({ currency: 1, status: 1 });
  });

  it("asArray works normally for plain string arrays", () => {
    const sel = new UniquSelect(["a", "b", "c"] as any);
    expect(sel.asArray).toEqual(["a", "b", "c"]);
    expect(sel.aggregates).toBeUndefined();
  });

  // Exclude-mode inversion — depends on `allFields` being a clean physical-
  // column list (no nav paths), since the result feeds straight into SELECT.
  it("asArray inverts exclude-mode {field: 0} against allFields", () => {
    const sel = new UniquSelect({ tenantId: 0 } as any, ["id", "tenantId", "name"]);
    expect(sel.asArray).toEqual(["id", "name"]);
  });

  it("asArray returns undefined for exclude-mode with no allFields", () => {
    const sel = new UniquSelect({ tenantId: 0 } as any);
    expect(sel.asArray).toBeUndefined();
  });

  it("asArray inversion drops every excluded field, preserving allFields order", () => {
    const sel = new UniquSelect({ b: 0, d: 0 } as any, ["a", "b", "c", "d", "e"]);
    expect(sel.asArray).toEqual(["a", "c", "e"]);
  });
});

// ── resolveAlias ─────────────────────────────────────────────────────────────

describe("resolveAlias", () => {
  it("uses $as when provided", () => {
    expect(resolveAlias({ $fn: "sum", $field: "amount", $as: "total" })).toBe("total");
  });

  it("spells count(*) count_star when $as is absent (uniqu's rule, the URL parser's too)", () => {
    expect(resolveAlias({ $fn: "count", $field: "*" })).toBe("count_star");
  });

  it("defaults a calendar bucket to {unit}_{field}", () => {
    expect(resolveAlias({ $bucket: "week", $field: "openedAt" })).toBe("week_openedAt");
  });

  it("generates fn_field for named field", () => {
    expect(resolveAlias({ $fn: "avg", $field: "price" })).toBe("avg_price");
  });
});

// ── TableMetadata: dimensions/measures ───────────────────────────────────────

describe("TableMetadata dimensions/measures", () => {
  it("populates dimensions and measures from annotations", () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(AggOrders, adapter);

    expect(table.dimensions).toEqual(["status", "region"]);
    expect(table.measures).toEqual(["amount", "quantity"]);
  });

  it("returns empty arrays when no annotations present", () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(PlainEvents, adapter);

    expect(table.dimensions).toEqual([]);
    expect(table.measures).toEqual([]);
  });
});

// ── Auto-indexing for dimensions ─────────────────────────────────────────────

describe("dimension auto-indexing", () => {
  it("creates plain indexes for dimension fields", () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(AggOrders, adapter);

    // 'status' and 'region' are dimensions without explicit indexes → auto-indexed
    expect(table.indexes.has("atscript__plain__status")).toBe(true);
    expect(table.indexes.get("atscript__plain__status")).toMatchObject({
      type: "plain",
      name: "status",
      fields: [{ name: "status", sort: "asc" }],
    });

    // 'region' has @db.column "region_code" → physical name resolved in index field
    expect(table.indexes.has("atscript__plain__region")).toBe(true);
    expect(table.indexes.get("atscript__plain__region")).toMatchObject({
      type: "plain",
      name: "region",
      fields: [{ name: "region_code", sort: "asc" }],
    });
  });

  it("skips auto-index when field has explicit @db.index.plain", () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(IndexedMetrics, adapter);

    // 'channel' has both @db.column.dimension and @db.index.plain → single index entry
    expect(table.indexes.has("atscript__plain__channel")).toBe(true);
    const channelIndexes = [...table.indexes.values()].filter((idx) =>
      idx.fields.some((f) => f.name === "channel"),
    );
    expect(channelIndexes).toHaveLength(1);
  });

  it("skips auto-index when field has explicit @db.index.unique", () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(IndexedMetrics, adapter);

    // 'code' has @db.column.dimension + @db.index.unique → no plain auto-index
    const codePlainKey = "atscript__plain__code";
    expect(table.indexes.has(codePlainKey)).toBe(false);

    // But the unique index exists
    expect(table.indexes.has("atscript__unique__code")).toBe(true);
  });

  it("auto-indexes dimension without explicit index", () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(IndexedMetrics, adapter);

    // 'source' has @db.column.dimension but no explicit index → auto-indexed
    expect(table.indexes.has("atscript__plain__source")).toBe(true);
    expect(table.indexes.get("atscript__plain__source")).toMatchObject({
      type: "plain",
      fields: [{ name: "source", sort: "asc" }],
    });
  });

  it("no auto-indexes when no dimensions", () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(PlainEvents, adapter);

    // PlainEvents has no @db.column.dimension → no auto-indexes
    const plainIndexes = [...table.indexes.values()].filter((idx) => idx.type === "plain");
    expect(plainIndexes).toHaveLength(0);
  });
});

// ── Validation ───────────────────────────────────────────────────────────────

describe("aggregate() validation", () => {
  let adapter: MockAdapter;
  let table: AtscriptDbTable<any>;

  beforeEach(() => {
    adapter = new MockAdapter();
    adapter.aggregateResult = [{ status: "active", total: 100 }];
    table = new AtscriptDbTable(AggOrders, adapter);
  });

  it("rejects plain field in $select not in $groupBy", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["status"],
        $select: ["status", "region"] as any, // 'region' not in $groupBy
      },
    };
    await expect(table.aggregate(query)).rejects.toThrow(DbError);
    await expect(table.aggregate(query)).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "$select", message: expect.stringContaining("region") }],
    });
  });

  it("strict mode: rejects non-dimension field in $groupBy", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["name"], // 'name' is not a dimension
      },
    };
    await expect(table.aggregate(query)).rejects.toThrow(DbError);
    await expect(table.aggregate(query)).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "$groupBy", message: expect.stringContaining("name") }],
    });
  });

  it("strict mode: rejects non-measure field in aggregate $field", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["status"],
        $select: [
          "status",
          { $fn: "sum", $field: "name", $as: "total" }, // 'name' is not a measure
        ] as any,
      },
    };
    await expect(table.aggregate(query)).rejects.toThrow(DbError);
    await expect(table.aggregate(query)).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "$select", message: expect.stringContaining("name") }],
    });
  });

  it("strict mode: allows count(*) without measure check", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["status"],
        $select: ["status", { $fn: "count", $field: "*", $as: "cnt" }] as any,
      },
    };
    const result = await table.aggregate(query);
    expect(result).toBeDefined();
  });

  it("strict mode: allows valid dimensions and measures", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["status", "region"],
        $select: [
          "status",
          "region",
          { $fn: "sum", $field: "amount", $as: "total" },
          { $fn: "count", $field: "*", $as: "cnt" },
        ] as any,
      },
    };
    const result = await table.aggregate(query);
    expect(result).toBeDefined();
  });
});

describe("aggregate() loose mode (no annotations)", () => {
  let adapter: MockAdapter;
  let table: AtscriptDbTable<any>;

  beforeEach(() => {
    adapter = new MockAdapter();
    adapter.aggregateResult = [{ category: "test", total: 50 }];
    table = new AtscriptDbTable(PlainEvents, adapter);
  });

  it("allows any field in $groupBy", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["category"],
        $select: ["category", { $fn: "sum", $field: "value", $as: "total" }] as any,
      },
    };
    const result = await table.aggregate(query);
    expect(result).toBeDefined();
  });

  it("a missing $groupBy is the ungrouped query ($groupBy: [])", async () => {
    const strict = new AtscriptDbTable(AggOrders, adapter);
    for (const [t, field] of [
      [table, "value"],
      [strict, "amount"],
    ] as const) {
      await expect(
        t.aggregate({
          filter: {},
          controls: { $select: [{ $fn: "sum", $field: field, $as: "total" }] },
        } as unknown as AggregateQuery),
      ).resolves.toBeDefined();
      const call = adapter.calls.findLast((c) => c.method === "aggregate")!;
      expect(call.args[0].controls.$groupBy).toEqual([]);
    }
  });

  it("a grouped query without $select selects its group keys — rows and $count", async () => {
    for (const $count of [undefined, true]) {
      await table.aggregate({
        filter: {},
        controls: { $groupBy: ["category"], $count },
      } as unknown as AggregateQuery);
      const call = adapter.calls.findLast((c) => c.method === "aggregate")!;
      expect(call.args[0].controls.$select.asArray).toEqual(["category"]);
    }
  });

  it("a $groupBy that is not an array is rejected", async () => {
    await expect(
      table.aggregate({
        filter: {},
        controls: { $groupBy: "category", $select: ["category"] },
      } as unknown as AggregateQuery),
    ).rejects.toMatchObject({ code: "INVALID_QUERY", errors: [{ path: "$groupBy" }] });
  });

  it("allows any field as aggregate $field", async () => {
    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["label"],
        $select: ["label", { $fn: "max", $field: "category", $as: "maxCat" }] as any,
      },
    };
    const result = await table.aggregate(query);
    expect(result).toBeDefined();
  });
});

describe("aggregate function allow-list", () => {
  let adapter: MockAdapter;
  let table: AtscriptDbTable<any>;

  beforeEach(() => {
    adapter = new MockAdapter();
    table = new AtscriptDbTable(PlainEvents, adapter);
  });

  it("assertAggregateFn passes sum/count/avg/min/max/countDistinct and throws INVALID_QUERY otherwise", () => {
    for (const fn of ["sum", "count", "avg", "min", "max", "countDistinct"]) {
      expect(() => assertAggregateFn(fn)).not.toThrow();
    }
    for (const fn of ["sleep", "SUM", "countdistinct", "toString", "constructor", 1]) {
      expect(() => assertAggregateFn(fn)).toThrow(DbError);
    }
  });

  it("an unknown $fn is rejected before the adapter (rows, $count, ungrouped, read paths)", async () => {
    const select = [{ $fn: "sleep", $field: "value" }];
    const rejection = {
      code: "INVALID_QUERY",
      errors: [
        {
          path: "$select",
          message:
            'Unknown aggregate function "sleep" — use sum, count, avg, min, max, countDistinct, first or last',
        },
      ],
    };
    for (const controls of [
      { $groupBy: ["category"], $select: ["category", ...select] },
      { $groupBy: ["category"], $select: select, $count: true },
      { $groupBy: [], $select: select },
    ]) {
      await expect(
        table.aggregate({ filter: {}, controls } as unknown as AggregateQuery),
      ).rejects.toMatchObject(rejection);
    }
    const query = { filter: {}, controls: { $select: select } } as any;
    await expect(table.findMany(query)).rejects.toMatchObject(rejection);
    await expect(table.count(query)).rejects.toMatchObject(rejection);
    expect(adapter.calls).toEqual([]);
  });

  it("'*' is count's only — sum(*) is rejected before the adapter", async () => {
    const controls = { $groupBy: [], $select: [{ $fn: "sum", $field: "*" }] };
    await expect(
      table.aggregate({ filter: {}, controls } as unknown as AggregateQuery),
    ).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [
        { path: "$select", message: 'Aggregate "sum" needs a field — only count accepts *' },
      ],
    });
    expect(adapter.calls).toEqual([]);
  });
});

// ── countDistinct + the aggregateFns() capability (since 0.1.136) ────────────

/** An adapter that renders countDistinct too (like every built-in adapter). */
class DistinctMockAdapter extends MockAdapter {
  override aggregateFns() {
    return ALL_AGGREGATE_FNS;
  }
}

const distinct = (field: string) => ({ $fn: "countDistinct", $field: field, $as: "n" });

describe("countDistinct and aggregateFns()", () => {
  it("the base adapter advertises sum/count/avg/min/max; ALL_AGGREGATE_FNS adds countDistinct, first, last", () => {
    expect([...new MockAdapter().aggregateFns()]).toEqual(["sum", "count", "avg", "min", "max"]);
    expect([...ALL_AGGREGATE_FNS]).toEqual([
      "sum",
      "count",
      "avg",
      "min",
      "max",
      "countDistinct",
      "first",
      "last",
    ]);
  });

  it("AGG_FN_NOT_SUPPORTED when the adapter lacks countDistinct — before the adapter runs", async () => {
    const adapter = new MockAdapter();
    const table = new AtscriptDbTable(PlainEvents, adapter);
    for (const controls of [
      { $groupBy: ["category"], $select: ["category", distinct("label")] },
      { $groupBy: ["category"], $select: [distinct("label")], $count: true },
    ]) {
      await expect(
        table.aggregate({ filter: {}, controls } as unknown as AggregateQuery),
      ).rejects.toMatchObject({
        code: "AGG_FN_NOT_SUPPORTED",
        errors: [
          {
            path: "$select",
            message: 'Aggregate function "countDistinct" is not supported by this adapter',
          },
        ],
      });
    }
    expect(adapter.calls).toEqual([]);
  });

  it("an adapter with countDistinct receives it (physical field, alias kept)", async () => {
    const adapter = new DistinctMockAdapter();
    adapter.aggregateResult = [{ status: "a", n: 2 }];
    const table = new AtscriptDbTable(AggOrders, adapter);
    const rows = await table.aggregate({
      filter: {},
      controls: { $groupBy: ["status"], $select: ["status", distinct("region")] },
    } as unknown as AggregateQuery);
    expect(rows).toEqual([{ status: "a", n: 2 }]);
    const call = adapter.calls.find((c) => c.method === "aggregate")!;
    expect(call.args[0].controls.$select.aggregates).toEqual([
      { $fn: "countDistinct", $field: "region_code", $as: "n" },
    ]);
  });

  it("strict mode: a countDistinct field may be a dimension or a measure, nothing else", async () => {
    const table = new AtscriptDbTable(AggOrders, new DistinctMockAdapter());
    const run = (field: string) =>
      table.aggregate({
        filter: {},
        controls: { $groupBy: ["status"], $select: ["status", distinct(field)] },
      } as unknown as AggregateQuery);
    await expect(run("region")).resolves.toBeDefined();
    await expect(run("amount")).resolves.toBeDefined();
    await expect(run("name")).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [
        { path: "$select", message: 'Aggregate field "name" is not a dimension or measure' },
      ],
    });
    // Other functions still need a measure
    await expect(
      table.aggregate({
        filter: {},
        controls: { $groupBy: ["status"], $select: [{ $fn: "sum", $field: "region" }] },
      } as unknown as AggregateQuery),
    ).rejects.toMatchObject({
      errors: [{ path: "$select", message: 'Aggregate field "region" is not a measure' }],
    });
  });

  it("countDistinct(*) is rejected (only count accepts *)", async () => {
    const adapter = new DistinctMockAdapter();
    const table = new AtscriptDbTable(PlainEvents, adapter);
    await expect(
      table.aggregate({
        filter: {},
        controls: { $groupBy: [], $select: [distinct("*")] },
      } as unknown as AggregateQuery),
    ).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [
        {
          path: "$select",
          message: 'Aggregate "countDistinct" needs a field — only count accepts *',
        },
      ],
    });
    expect(adapter.calls).toEqual([]);
  });

  it('rejects "_id" as a computed alias (the group key of document stores), for every entry kind', () => {
    const fields = {
      flatMap: new Map(),
      navFields: new Set<string>(),
      physicalNames: new Set<string>(),
    };
    for (const entry of [
      { $fn: "sum", $field: "qty", $as: "_id" },
      { $fn: "count", $field: "*", $as: "_id" },
    ]) {
      expect(() =>
        normalizeComputedSelect({ $groupBy: ["a"], $select: ["a", entry] }, fields as never, true),
      ).toThrowError(expect.objectContaining({ code: "INVALID_QUERY" }));
    }
  });

  it("resolveCalendarBuckets is a deprecated alias of normalizeComputedSelect", () => {
    expect(resolveCalendarBuckets).toBe(normalizeComputedSelect);
  });
});

// ── Delegation and result mapping ────────────────────────────────────────────

describe("aggregate() delegation", () => {
  it("delegates to adapter.aggregate() with translated query", async () => {
    const adapter = new MockAdapter();
    adapter.aggregateResult = [{ status: "active", region_code: "US", total: 500 }];
    const table = new AtscriptDbTable(AggOrders, adapter);

    const query: AggregateQuery = {
      filter: { status: "active" },
      controls: {
        $groupBy: ["status", "region"],
        $select: ["status", "region", { $fn: "sum", $field: "amount", $as: "total" }] as any,
      },
    };

    await table.aggregate(query);

    // Adapter was called
    const aggCall = adapter.calls.find((c) => c.method === "aggregate");
    expect(aggCall).toBeDefined();

    // Query was translated: 'region' → 'region_code' (from @db.column annotation)
    const translatedControls = aggCall!.args[0].controls;
    expect(translatedControls.$groupBy).toContain("region_code");
  });

  it("reverse-maps physical field names in results", async () => {
    const adapter = new MockAdapter();
    // Adapter returns physical column names
    adapter.aggregateResult = [{ status: "active", region_code: "US", total: 500 }];
    const table = new AtscriptDbTable(AggOrders, adapter);

    const query: AggregateQuery = {
      filter: {},
      controls: {
        $groupBy: ["status", "region"],
        $select: ["status", "region", { $fn: "sum", $field: "amount", $as: "total" }] as any,
      },
    };

    const result = await table.aggregate(query);

    // Result should have logical field names
    expect(result[0]).toHaveProperty("region");
    expect(result[0]).toHaveProperty("status");
    expect(result[0]).toHaveProperty("total");
    // Physical name 'region_code' should be mapped back to 'region'
    expect(result[0]).not.toHaveProperty("region_code");
  });
});

// ── BaseDbAdapter default ────────────────────────────────────────────────────

describe("BaseDbAdapter.aggregate() default", () => {
  it("throws Error by default", async () => {
    // BaseDbAdapter.aggregate throws
    // We test via the MockAdapter which overrides it, so test the base class directly
    const { BaseDbAdapter } = await import("../base-adapter");
    const base = Object.create(BaseDbAdapter.prototype);
    await expect(base.aggregate({})).rejects.toThrow("Aggregation not supported by this adapter");
  });
});

// ── Aggregate row shape (since 0.1.128) ──────────────────────────────────────
// `aggregate()` rows go through the strategy's `reconstructFromRead`, exactly
// like regular rows: a flattened leaf column comes back nested, boolean /
// decimal / JSON grouped columns are coerced, aliases are copied as-is.
// Adapters that already return nested objects (MongoDB) are untouched.

describe("aggregate() row shape — dotted logical paths nest like regular rows", () => {
  const cnt = { $fn: "count", $field: "*", $as: "cnt" };

  it("relational: a flattened leaf column comes back nested; $groupBy / $having translate to the column", async () => {
    const adapter = new MockAdapter();
    adapter.aggregateResult = [
      { stats__views: 1, cnt: 2 },
      { stats__views: 5, cnt: 1 },
    ];
    const table = new AtscriptDbTable(AggPages, adapter);
    const result = await table.aggregate({
      filter: {},
      controls: {
        $groupBy: ["stats.views"],
        $select: ["stats.views", cnt],
        $having: { "stats.views": { $gt: 0 } },
      },
    } as any);
    expect(result).toEqual([
      { stats: { views: 1 }, cnt: 2 },
      { stats: { views: 5 }, cnt: 1 },
    ]);
    const sent = adapter.calls.find((c) => c.method === "aggregate")!.args[0];
    expect(sent.controls.$groupBy).toEqual(["stats__views"]);
    expect(sent.controls.$having).toEqual({ stats__views: { $gt: 0 } });
  });

  it("relational: aliases and plain grouped columns are assigned as-is (an alias is never nested)", async () => {
    const adapter = new MockAdapter();
    adapter.aggregateResult = [{ title: "a", stats__views: 1, "n.total": 2 }];
    const table = new AtscriptDbTable(AggPages, adapter);
    const result = await table.aggregate({
      filter: {},
      controls: {
        $groupBy: ["title", "stats.views"],
        $select: ["title", "stats.views", { $fn: "count", $field: "*", $as: "n.total" }],
      },
    } as any);
    expect(result).toEqual([{ title: "a", stats: { views: 1 }, "n.total": 2 }]);
  });

  it("nested-object adapter: already-nested rows are a no-op; the dotted $groupBy path is sent as-is", async () => {
    const adapter = new NestedMockAdapter();
    adapter.aggregateResult = [
      { stats: { views: 1 }, cnt: 2 },
      { metadata: { clicks: 5 }, cnt: 1 },
    ];
    const table = new AtscriptDbTable(AggPages, adapter);
    const result = await table.aggregate({
      filter: {},
      controls: { $groupBy: ["metadata.clicks"], $select: ["metadata.clicks", cnt] },
    } as any);
    expect(result).toEqual([
      { stats: { views: 1 }, cnt: 2 },
      { metadata: { clicks: 5 }, cnt: 1 },
    ]);
    const sent = adapter.calls.find((c) => c.method === "aggregate")!.args[0];
    expect(sent.controls.$groupBy).toEqual(["metadata.clicks"]);
  });
});
