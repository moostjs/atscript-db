import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { ValidatorError } from "@atscript/typescript/utils";
import { HttpError } from "@moostjs/event-http";
import type { Uniquery } from "@uniqu/core";
import { buildUrl } from "@uniqu/url/builder";
import { createEventContext, setControllerContext } from "moost";

import { AsDbController } from "../as-db.controller";
import { createMockReadable } from "./test-utils";

// ── Mock table ──────────────────────────────────────────────────────────────

function deriveIdentifications(
  primaryKeys: readonly string[],
  indexes: Map<string, { type: string; name: string; fields: { name: string }[] }>,
): Array<{ fields: readonly string[]; source: string }> {
  const out: Array<{ fields: readonly string[]; source: string }> = [];
  if (primaryKeys.length > 0) {
    out.push({ fields: [...primaryKeys], source: "primaryKey" });
  }
  for (const index of indexes.values()) {
    if (index.type === "unique") {
      out.push({ fields: index.fields.map((f) => f.name), source: index.name });
    }
  }
  return out;
}

function createMockTable(overrides: Record<string, any> = {}) {
  const mockValidator = {
    validate: vi.fn().mockReturnValue(true),
    errors: [],
  };

  const primaryKeys = overrides.primaryKeys ?? ["id"];
  const indexes: Map<string, any> = overrides.indexes ?? new Map();
  const identifications = overrides.identifications ?? deriveIdentifications(primaryKeys, indexes);

  return createMockReadable({
    tableName: "test_table",
    type: {
      __is_atscript_annotated_type: true,
      type: { kind: "object", props: new Map(), propsPatterns: [], tags: new Set() },
      metadata: new Map(),
    },
    flatMap: new Map([
      ["", {} as any],
      ["id", {} as any],
      ["name", {} as any],
      ["email", {} as any],
      ["status", {} as any],
      ["amount", {} as any],
      ["region", {} as any],
      ["total", {} as any],
    ]),
    primaryKeys,
    preferredId: primaryKeys,
    identifications,
    uniqueProps: new Set<string>(),
    indexes,
    relations: new Map(),
    // Deliberate mock change (0.1.128): the capability gate is closed-world —
    // every path a request uses must be a descriptor, so the aggregate tests'
    // `status` / `amount` / `region` are declared here (`total` stays an alias).
    fieldDescriptors: [
      { path: "id", ignored: false, isIndexed: true },
      { path: "name", ignored: false, isIndexed: false },
      { path: "email", ignored: false, isIndexed: true },
      { path: "status", ignored: false, isIndexed: false },
      { path: "amount", ignored: false, isIndexed: false },
      { path: "region", ignored: false, isIndexed: false },
    ],
    isView: false,
    isSearchable: vi.fn().mockReturnValue(false),
    isVectorSearchable: vi.fn().mockReturnValue(false),
    canFilterField: vi.fn().mockReturnValue(true),
    canSortField: vi.fn().mockReturnValue(true),
    getSearchIndexes: vi.fn().mockReturnValue([]),
    getValidator: vi.fn().mockReturnValue(mockValidator),
    resolveIdFilter: vi.fn().mockImplementation((id: unknown) => {
      if (id === null || typeof id !== "object") return { id };
      return { ...(id as Record<string, unknown>) };
    }),
    findMany: vi.fn().mockResolvedValue([{ id: "1", name: "Alice" }]),
    findOne: vi.fn().mockResolvedValue({ id: "1", name: "Alice" }),
    findById: vi.fn().mockResolvedValue({ id: "1", name: "Alice" }),
    findManyWithCount: vi.fn().mockResolvedValue({ data: [{ id: "1", name: "Alice" }], count: 1 }),
    search: vi.fn().mockResolvedValue([{ id: "1", name: "Alice" }]),
    searchWithCount: vi.fn().mockResolvedValue({ data: [{ id: "1", name: "Alice" }], count: 1 }),
    vectorSearch: vi.fn().mockResolvedValue([{ id: "1", name: "Alice" }]),
    vectorSearchWithCount: vi
      .fn()
      .mockResolvedValue({ data: [{ id: "1", name: "Alice" }], count: 1 }),
    count: vi.fn().mockResolvedValue(42),
    aggregate: vi.fn().mockResolvedValue([{ status: "active", total: 100 }]),
    insertOne: vi.fn().mockResolvedValue({ insertedId: "1" }),
    insertMany: vi.fn().mockResolvedValue({ insertedCount: 2, insertedIds: ["1", "2"] }),
    replaceOne: vi.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
    updateOne: vi.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 }),
    bulkReplace: vi.fn().mockResolvedValue({ matchedCount: 2, modifiedCount: 2 }),
    bulkUpdate: vi.fn().mockResolvedValue({ matchedCount: 2, modifiedCount: 2 }),
    deleteOne: vi.fn().mockResolvedValue({ deletedCount: 1 }),
    ...overrides,
  });
}

// ── Mock app ──────────────────────────────────────────────────────────────

function createMockApp() {
  return {
    getLogger: vi.fn().mockReturnValue({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      log: vi.fn(),
      debug: vi.fn(),
    }),
  } as any;
}

// ── Helper: built-in write failures are THROWN as HttpError (since 0.1.128) ──

async function expectHttpError(p: Promise<unknown>, statusCode: number): Promise<HttpError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).body.statusCode).toBe(statusCode);
  return err as HttpError;
}

// ── Helper: construct controller bypassing DI decorators ─────────────────

function createController(tableOverrides: Record<string, any> = {}) {
  const table = createMockTable(tableOverrides);
  const app = createMockApp();
  // Construct directly — @Inject is a no-op at runtime without Moost DI
  const controller = new AsDbController(app, table);
  return { controller, table, app };
}

/** `$vector` from text needs an embedding provider; the default one throws 501. */
class VectorController extends AsDbController {
  protected override computeEmbedding(): Promise<number[]> {
    return Promise.resolve([1, 2, 3]);
  }
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("AsDbController", () => {
  let controller: AsDbController;
  let table: ReturnType<typeof createMockTable>;

  beforeEach(() => {
    const ctx = createController();
    controller = ctx.controller;
    table = ctx.table;
  });

  // ── Constructor ──────────────────────────────────────────────────────

  describe("constructor", () => {
    it("should set up logger with table name", () => {
      const app = createMockApp();
      const t = createMockTable();
      new AsDbController(app, t);
      expect(app.getLogger).toHaveBeenCalledWith("db [test_table]");
    });
  });

  // ── HTTP path resolution (db.http.path metadata) ────────────────────

  describe("db.http.path (per-app publish, not constructor stamping)", () => {
    const withOverview = (ctor: Function, computedPrefix: string) => {
      const app = createMockApp();
      app.getControllersOverview = vi
        .fn()
        .mockReturnValue([{ type: ctor, computedPrefix, meta: {}, handlers: [] }]);
      return app;
    };

    it("the constructor never writes db.http.path (not from the ambient prefix either)", () => {
      const app = createMockApp();
      const t = createMockTable();
      createEventContext({ logger: app.getLogger() }, () => {
        setControllerContext({} as Record<string, unknown>, "method", "", {
          prefix: "api/db/tables/test",
        });
        new AsDbController(app, t);
      });
      expect(t.type.metadata.get("db.http.path")).toBeUndefined();
    });

    it("/meta carries the path of the controller's own overview entry", async () => {
      const t = createMockTable();
      class TestController extends AsDbController {}
      const app = withOverview(TestController, "api/db/tables/from-overview");
      const ctrl = new TestController(app, t);
      const meta = await ctrl.meta();
      expect((meta.type as any).metadata["db.http.path"]).toBe("/api/db/tables/from-overview");
      // The runtime metadata is the compat mirror (published for the app).
      expect(t.type.metadata.get("db.http.path")).toBe("/api/db/tables/from-overview");
    });

    it.each([
      ["api/already/slashed", "/api/already/slashed"],
      ["/api/already/slashed", "/api/already/slashed"],
      ["//api//double/", "/api/double"],
      ["api/trailing/", "/api/trailing"],
    ])("normalizes %j to %j", async (prefix, expected) => {
      const t = createMockTable();
      class TestController extends AsDbController {}
      const ctrl = new TestController(withOverview(TestController, prefix), t);
      const meta = await ctrl.meta();
      expect((meta.type as any).metadata["db.http.path"]).toBe(expected);
    });

    it("leaves metadata unset when no overview is available", async () => {
      const app = createMockApp();
      const t = createMockTable();
      const ctrl = new AsDbController(app, t);
      const meta = await ctrl.meta();
      expect(t.type.metadata.get("db.http.path")).toBeUndefined();
      expect((meta.type as any).metadata?.["db.http.path"]).toBeUndefined();
    });
  });

  // ── GET /query ──────────────────────────────────────────────────────

  describe("query", () => {
    it("should call table.findMany for basic query", async () => {
      const result = await controller.query("/query?");
      expect(table.findMany).toHaveBeenCalled();
      expect(result).toEqual([{ id: "1", name: "Alice" }]);
    });

    it("should apply default limit of 1000", async () => {
      await controller.query("/query?");
      const call = table.findMany.mock.calls[0][0];
      expect(call.controls.$limit).toBe(1000);
    });

    it("should respect explicit limit", async () => {
      await controller.query("/query?$limit=50");
      const call = table.findMany.mock.calls[0][0];
      expect(call.controls.$limit).toBe(50);
    });

    it("should call table.count when $count is set", async () => {
      const result = await controller.query("/query?$count=true");
      expect(table.count).toHaveBeenCalled();
      expect(result).toBe(42);
    });

    it("should call table.search when $search is set and searchable", async () => {
      table.isSearchable.mockReturnValue(true);
      await controller.query("/query?$search=hello");
      expect(table.search).toHaveBeenCalledWith(
        "hello",
        expect.objectContaining({ filter: {} }),
        undefined,
      );
    });

    it("should pass $index to search", async () => {
      table.isSearchable.mockReturnValue(true);
      await controller.query("/query?$search=hello&$index=myIndex");
      expect(table.search).toHaveBeenCalledWith("hello", expect.any(Object), "myIndex");
    });

    // `$rank=false` (since 0.1.175) arrives as a string; the controller makes it a boolean.
    it("passes $rank=false to search as a boolean", async () => {
      table.isSearchable.mockReturnValue(true);
      await controller.query("/query?$search=hello&$rank=false");
      expect(table.search.mock.calls[0][1].controls.$rank).toBe(false);
      await controller.query("/query?$search=hello&$rank=true");
      expect(table.search.mock.calls[1][1].controls.$rank).toBe(true);
    });

    it("$rank: false survives the client URL round trip", async () => {
      table.isSearchable.mockReturnValue(true);
      const qs = buildUrl({ controls: { $search: "hello", $rank: false } } as Uniquery);
      await controller.query(`/query?${qs}`);
      expect(table.search.mock.calls[0][1].controls.$rank).toBe(false);
    });

    it("rejects a $rank that is not a boolean (400)", async () => {
      table.isSearchable.mockReturnValue(true);
      const result = await controller.query("/query?$search=hello&$rank=nope");
      expect(result).toBeInstanceOf(HttpError);
      expect((result as HttpError).body.statusCode).toBe(400);
      expect(table.search).not.toHaveBeenCalled();
    });

    it("should fall back to findMany when not searchable", async () => {
      table.isSearchable.mockReturnValue(false);
      await controller.query("/query?$search=hello");
      expect(table.search).not.toHaveBeenCalled();
      expect(table.findMany).toHaveBeenCalled();
    });

    // A vector-only table reports `isSearchable() === false` — a vector index
    // answers `vectorSearch()` and never `search()`. `$vector` still has to
    // reach the vector path, because the term it carries is embedding INPUT,
    // not a text query: the strategy resolver reads `$vector` before the
    // text-search gate, and that ordering is what this pins.
    it("routes $search + $vector to vectorSearch when the table is not text-searchable", async () => {
      const ctx = createController();
      ctx.table.isSearchable.mockReturnValue(false);
      ctx.table.isVectorSearchable.mockReturnValue(true);
      const vectorController = new VectorController((ctx as any).app, ctx.table as any);
      await vectorController.query("/query?$search=hello&$vector=embedding");
      expect(ctx.table.vectorSearch).toHaveBeenCalled();
      expect(ctx.table.search).not.toHaveBeenCalled();
      expect(ctx.table.findMany).not.toHaveBeenCalled();
    });

    it("should parse filter from URL", async () => {
      await controller.query("/query?name=Alice");
      const call = table.findMany.mock.calls[0][0];
      expect(call.filter).toEqual({ name: "Alice" });
    });

    it("should parse sort from URL", async () => {
      await controller.query("/query?$sort=name");
      const call = table.findMany.mock.calls[0][0];
      expect(call.controls.$sort).toEqual({ name: 1 });
    });

    it("should parse hex strings (e.g. ObjectId) in filter values without error", async () => {
      const result = await controller.query("/query?id=69aca32e434504011457636c");
      expect(result).not.toBeInstanceOf(HttpError);
      const call = table.findMany.mock.calls[0][0];
      expect(call.filter).toEqual({ id: "69aca32e434504011457636c" });
    });

    it("widens string-array projection with preferred ID fields", async () => {
      const ctx = createController({ preferredId: ["slug"] });
      vi.spyOn(ctx.controller as any, "transformProjection").mockReturnValue(["name"]);
      await ctx.controller.query("/query?");
      const call = ctx.table.findMany.mock.calls[0][0];
      expect(call.controls.$select).toEqual(["name", "slug"]);
    });

    it("widens pure inclusion projection maps with preferred ID fields", async () => {
      const ctx = createController({ preferredId: ["slug"] });
      vi.spyOn(ctx.controller as any, "transformProjection").mockReturnValue({ name: 1 });
      await ctx.controller.query("/query?");
      const call = ctx.table.findMany.mock.calls[0][0];
      expect(call.controls.$select).toEqual({ name: 1, slug: 1 });
    });

    it("converts exclusion projection maps before adding preferred ID fields", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "transformProjection").mockReturnValue({ id: 0 });
      await ctx.controller.query("/query?");
      const call = ctx.table.findMany.mock.calls[0][0];
      // Inverts over every listed leaf descriptor (the deliberate 0.1.128 mock
      // change added status / amount / region), then re-adds the preferred id.
      expect(call.controls.$select).toEqual({
        name: 1,
        email: 1,
        status: 1,
        amount: 1,
        region: 1,
        id: 1,
      });
    });

    it("rejects mixed inclusion/exclusion projection maps before reading", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "transformProjection").mockReturnValue({ name: 1, id: 0 });
      await expect(ctx.controller.query("/query?")).rejects.toMatchObject({
        message: "Mixed inclusion/exclusion $select maps are not supported",
        body: { statusCode: 400 },
      });
      expect(ctx.table.findMany).not.toHaveBeenCalled();
    });

    it("widens search-path projection with preferred ID fields", async () => {
      const ctx = createController({ preferredId: ["slug"] });
      ctx.table.isSearchable.mockReturnValue(true);
      vi.spyOn(ctx.controller as any, "transformProjection").mockReturnValue(["name"]);
      await ctx.controller.query("/query?$search=hello");
      const call = ctx.table.search.mock.calls[0][1];
      expect(call.controls.$select).toEqual(["name", "slug"]);
    });

    it("does NOT widen $count projection with preferred ID fields", async () => {
      // The count path returns a number — there are no rows to widen, so the
      // raw user-requested projection passes through unchanged.
      const ctx = createController({ preferredId: ["slug"] });
      vi.spyOn(ctx.controller as any, "transformProjection").mockReturnValue(["name"]);
      await ctx.controller.query("/query?$count=true");
      const call = ctx.table.count.mock.calls[0][0];
      expect(call.controls.$select).toEqual(["name"]);
    });
  });

  // ── GET /query (aggregate) ──────────────────────────────────────────

  describe("query (aggregate)", () => {
    it("should call readable.aggregate when $groupBy is present", async () => {
      const result = await controller.query(
        "/query?$groupBy=status&$select=status,sum(amount):total",
      );
      expect(table.aggregate).toHaveBeenCalled();
      expect(table.findMany).not.toHaveBeenCalled();
      expect(result).toEqual([{ status: "active", total: 100 }]);
    });

    it("should return 400 when $groupBy and $with are combined", async () => {
      const ctx = createController({ relations: new Map([["tags", {}]]) });
      const result = await ctx.controller.query("/query?$groupBy=status&$with=tags");
      expect(result).toBeInstanceOf(HttpError);
      expect((result as HttpError).body.statusCode).toBe(400);
      expect((result as HttpError).body.message).toContain("$with");
      expect(ctx.table.aggregate).not.toHaveBeenCalled();
    });

    it("should pass $count through to aggregate", async () => {
      await controller.query("/query?$groupBy=status&$count=true");
      expect(table.aggregate).toHaveBeenCalled();
      const call = table.aggregate.mock.calls[0][0];
      expect(call.controls.$count).toBe(true);
    });

    it("should apply filter to aggregate query", async () => {
      await controller.query("/query?status=active&$groupBy=region");
      const call = table.aggregate.mock.calls[0][0];
      expect(call.filter).toEqual({ status: "active" });
    });

    it("should pass sort through to aggregate", async () => {
      await controller.query("/query?$groupBy=status&$select=status,sum(amount):total&$sort=total");
      const call = table.aggregate.mock.calls[0][0];
      expect(call.controls.$sort).toEqual({ total: 1 });
    });

    it("should pass pagination controls through to aggregate", async () => {
      await controller.query("/query?$groupBy=status&$skip=10&$limit=5");
      const call = table.aggregate.mock.calls[0][0];
      expect(call.controls.$skip).toBe(10);
      expect(call.controls.$limit).toBe(5);
    });

    it("should apply transformFilter to aggregate query", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "transformFilter").mockReturnValue({ tenant: "abc" });
      await ctx.controller.query("/query?$groupBy=status");
      const call = ctx.table.aggregate.mock.calls[0][0];
      expect(call.filter).toEqual({ tenant: "abc" });
    });

    it("does NOT widen aggregate projection with preferred ID fields", async () => {
      // Aggregate returns group-keys + measures, not row identifiers — the
      // preferred-id baseline does not apply.
      const ctx = createController({ preferredId: ["slug"] });
      await ctx.controller.query("/query?$groupBy=status&$select=status,sum(amount):total");
      const call = ctx.table.aggregate.mock.calls[0][0];
      const select = call.controls.$select as unknown;
      const flatString = Array.isArray(select)
        ? (select as unknown[]).map(String).join(",")
        : JSON.stringify(select);
      expect(flatString).not.toContain("slug");
    });
  });

  // ── GET /pages ──────────────────────────────────────────────────────

  describe("pages", () => {
    it("should call table.findManyWithCount", async () => {
      const result = await controller.pages("/pages?");
      expect(table.findManyWithCount).toHaveBeenCalled();
      expect(result).toEqual({
        data: [{ id: "1", name: "Alice" }],
        page: 1,
        itemsPerPage: 10,
        pages: 1,
        count: 1,
      });
    });

    it("should respect $page and $size", async () => {
      table.findManyWithCount.mockResolvedValue({
        data: [{ id: "2", name: "Bob" }],
        count: 50,
      });
      const result = (await controller.pages("/pages?$page=3&$size=5")) as any;
      expect(result.page).toBe(3);
      expect(result.itemsPerPage).toBe(5);
      expect(result.pages).toBe(10);
      expect(result.count).toBe(50);
      // Check skip/limit passed to table
      const call = table.findManyWithCount.mock.calls[0][0];
      expect(call.controls.$skip).toBe(10); // (3-1)*5
      expect(call.controls.$limit).toBe(5);
    });

    it("should use searchWithCount when $search and searchable", async () => {
      table.isSearchable.mockReturnValue(true);
      await controller.pages("/pages?$search=hello");
      expect(table.searchWithCount).toHaveBeenCalledWith("hello", expect.any(Object), undefined);
      expect(table.findManyWithCount).not.toHaveBeenCalled();
    });

    it("passes $rank=false to searchWithCount as a boolean", async () => {
      table.isSearchable.mockReturnValue(true);
      await controller.pages("/pages?$search=hello&$rank=false");
      expect(table.searchWithCount.mock.calls[0][1].controls.$rank).toBe(false);
    });

    it("should default page to 1 and size to 10", async () => {
      await controller.pages("/pages?");
      const call = table.findManyWithCount.mock.calls[0][0];
      expect(call.controls.$skip).toBe(0);
      expect(call.controls.$limit).toBe(10);
    });

    it("widens pages vector-search projection with preferred ID fields", async () => {
      const ctx = createController({ preferredId: ["slug"] });
      const vectorController = new VectorController((ctx as any).app, ctx.table as any);
      vi.spyOn(vectorController as any, "transformProjection").mockReturnValue(["name"]);
      await vectorController.pages("/pages?$search=hello&$vector=embedding");
      const call = ctx.table.vectorSearchWithCount.mock.calls[0][2];
      expect(call.controls.$select).toEqual(["name", "slug"]);
    });
  });

  // ── GET /one/:id ──────────────────────────────────────────────────

  describe("getOne", () => {
    it("should resolve the id filter and call findOne with it", async () => {
      const result = await controller.getOne("123", "/one/123?");
      expect(table.resolveIdFilter).toHaveBeenCalledWith("123", undefined);
      expect(table.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ filter: { id: "123" } }),
      );
      expect(table.findById).not.toHaveBeenCalled();
      expect(result).toEqual({ id: "1", name: "Alice" });
    });

    it("should return 404 when not found", async () => {
      table.findOne.mockResolvedValue(null);
      const result = await controller.getOne("999", "/one/999?");
      expect(result).toBeInstanceOf(HttpError);
      expect((result as HttpError).body.statusCode).toBe(404);
    });

    it("should return 404 when id cannot be resolved (resolveIdFilter → null)", async () => {
      table.resolveIdFilter.mockReturnValue(null);
      const result = await controller.getOne("999", "/one/999?");
      expect(table.findOne).not.toHaveBeenCalled();
      expect(result).toBeInstanceOf(HttpError);
      expect((result as HttpError).body.statusCode).toBe(404);
    });

    it("should reject filtering on one endpoint", async () => {
      const result = await controller.getOne("123", "/one/123?name=Alice");
      expect(result).toBeInstanceOf(HttpError);
      expect((result as HttpError).body.statusCode).toBe(400);
    });

    it("widens getOne projection with preferred ID fields", async () => {
      const ctx = createController({ preferredId: ["slug"] });
      vi.spyOn(ctx.controller as any, "transformProjection").mockReturnValue(["name"]);
      await ctx.controller.getOne("alpha", "/one/alpha?$select=name");
      const call = ctx.table.findOne.mock.calls[0][0];
      expect(call.controls.$select).toEqual(["name", "slug"]);
    });
  });

  // ── GET /one (composite key) ──────────────────────────────────────

  describe("getOneComposite", () => {
    it("should resolve composite id filter and call findOne", async () => {
      const ctx = createController({ primaryKeys: ["taskId", "tagId"] });
      const result = await ctx.controller.getOneComposite(
        { taskId: "5", tagId: "1" },
        "/one?taskId=5&tagId=1",
      );
      expect(ctx.table.resolveIdFilter).toHaveBeenCalledWith(
        { taskId: "5", tagId: "1" },
        undefined,
      );
      expect(ctx.table.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ filter: { taskId: "5", tagId: "1" } }),
      );
      expect(ctx.table.findById).not.toHaveBeenCalled();
      expect(result).toEqual({ id: "1", name: "Alice" });
    });

    it("should resolve compound unique index and call findOne", async () => {
      const ctx = createController({
        indexes: new Map([
          [
            "email_tenant",
            {
              key: "email_tenant",
              name: "email_tenant",
              type: "unique",
              fields: [
                { name: "email", sort: "asc" },
                { name: "tenantId", sort: "asc" },
              ],
            },
          ],
        ]),
      });
      const result = await ctx.controller.getOneComposite(
        { email: "alice", tenantId: "T1" },
        "/one?email=alice&tenantId=T1",
      );
      expect(ctx.table.resolveIdFilter).toHaveBeenCalledWith(
        { email: "alice", tenantId: "T1" },
        undefined,
      );
      expect(ctx.table.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ filter: { email: "alice", tenantId: "T1" } }),
      );
      expect(ctx.table.findById).not.toHaveBeenCalled();
      expect(result).toEqual({ id: "1", name: "Alice" });
    });

    it("should return 400 when query params match no composite key or unique index", async () => {
      const ctx = createController({ primaryKeys: ["taskId", "tagId"] });
      const result = await ctx.controller.getOneComposite({ taskId: "5" }, "/one?taskId=5");
      expect(result).toBeInstanceOf(HttpError);
      expect((result as HttpError).body.statusCode).toBe(400);
    });

    it("should return 400 when query params match no identification (PK or unique index)", async () => {
      const result = await controller.getOneComposite({ unknown: "x" }, "/one?unknown=x");
      expect(result).toBeInstanceOf(HttpError);
      expect((result as HttpError).body.statusCode).toBe(400);
    });

    it("accepts a single-field unique-index identifier via query params (e.g. ?username=admin)", async () => {
      const ctx = createController({
        primaryKeys: ["id"],
        indexes: new Map([
          [
            "by_username",
            {
              key: "by_username",
              name: "by_username",
              type: "unique",
              fields: [{ name: "username", sort: "asc" }],
            },
          ],
        ]),
      });
      const result = await ctx.controller.getOneComposite(
        { username: "alice" },
        "/one?username=alice",
      );
      expect(ctx.table.resolveIdFilter).toHaveBeenCalledWith({ username: "alice" }, undefined);
      expect(ctx.table.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ filter: { username: "alice" } }),
      );
      expect(result).toEqual({ id: "1", name: "Alice" });
    });

    it("should return 404 when not found", async () => {
      const ctx = createController({
        primaryKeys: ["taskId", "tagId"],
        findOne: vi.fn().mockResolvedValue(null),
      });
      const result = await ctx.controller.getOneComposite(
        { taskId: "5", tagId: "99" },
        "/one?taskId=5&tagId=99",
      );
      expect(result).toBeInstanceOf(HttpError);
      expect((result as HttpError).body.statusCode).toBe(404);
    });

    it("widens getOneComposite projection with preferred ID fields", async () => {
      const ctx = createController({
        primaryKeys: ["taskId", "tagId"],
        preferredId: ["slug"],
      });
      vi.spyOn(ctx.controller as any, "transformProjection").mockReturnValue(["name"]);
      await ctx.controller.getOneComposite(
        { taskId: "5", tagId: "1" },
        "/one?taskId=5&tagId=1&$select=name",
      );
      const call = ctx.table.findOne.mock.calls[0][0];
      expect(call.controls.$select).toEqual(["name", "slug"]);
    });

    it("accepts PK values containing characters reserved by the uniquery lexer (e.g. '-')", async () => {
      const ctx = createController({
        primaryKeys: ["id"],
        indexes: new Map([
          [
            "by_sku",
            {
              key: "by_sku",
              name: "by_sku",
              type: "unique",
              fields: [{ name: "sku", sort: "asc" }],
            },
          ],
        ]),
      });
      const result = await ctx.controller.getOneComposite(
        { sku: "SKU-00006" },
        "/one?sku=SKU-00006",
      );
      expect(ctx.table.resolveIdFilter).toHaveBeenCalledWith({ sku: "SKU-00006" }, undefined);
      expect(ctx.table.findOne).toHaveBeenCalledWith(
        expect.objectContaining({ filter: { sku: "SKU-00006" } }),
      );
      expect(result).toEqual({ id: "1", name: "Alice" });
    });
  });

  // ── POST / ────────────────────────────────────────────────────────

  describe("insert", () => {
    it("should insert a single record", async () => {
      const result = await controller.insert({ name: "Bob" });
      expect(table.insertOne).toHaveBeenCalledWith({ name: "Bob" });
      expect(result).toEqual({ insertedId: "1" });
    });

    it("should insert many records", async () => {
      const result = await controller.insert([{ name: "A" }, { name: "B" }]);
      expect(table.insertMany).toHaveBeenCalledWith([{ name: "A" }, { name: "B" }]);
      expect(result).toEqual({ insertedCount: 2, insertedIds: ["1", "2"] });
    });

    it("should use insertMany for single-item array", async () => {
      table.insertMany.mockResolvedValue({ insertedCount: 1, insertedIds: ["1"] });
      const result = await controller.insert([{ name: "Solo" }]);
      expect(table.insertMany).toHaveBeenCalledWith([{ name: "Solo" }]);
      expect(table.insertOne).not.toHaveBeenCalled();
      expect(result).toEqual({ insertedCount: 1, insertedIds: ["1"] });
    });

    it("should propagate ValidatorError from table", async () => {
      table.insertOne.mockRejectedValue(
        new ValidatorError([{ path: "name", message: "required" }]),
      );
      await expect(controller.insert({ bad: true })).rejects.toBeInstanceOf(ValidatorError);
    });

    it("should call onWrite hook", async () => {
      const ctx = createController();
      const spy = vi.spyOn(ctx.controller as any, "onWrite");
      await ctx.controller.insert({ name: "Test" });
      expect(spy).toHaveBeenCalledWith("insert", { name: "Test" });
    });

    it("should return 500 when onWrite returns undefined", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "onWrite").mockReturnValue(undefined);
      await expectHttpError(ctx.controller.insert({ name: "Test" }), 500);
    });
  });

  // ── PUT / ─────────────────────────────────────────────────────────

  describe("replace", () => {
    it("should call table.replaceOne", async () => {
      const result = await controller.replace({ id: "1", name: "Updated" });
      expect(table.replaceOne).toHaveBeenCalledWith({ id: "1", name: "Updated" });
      expect(result).toEqual({ matchedCount: 1, modifiedCount: 1 });
    });

    it("should propagate ValidatorError from table", async () => {
      table.replaceOne.mockRejectedValue(new ValidatorError([{ path: "id", message: "required" }]));
      await expect(controller.replace({ bad: true })).rejects.toBeInstanceOf(ValidatorError);
    });
  });

  // ── PUT / (batch) ────────────────────────────────────────────────

  describe("replace (batch)", () => {
    it("should call table.bulkReplace for array payload", async () => {
      const payload = [
        { id: "1", name: "A" },
        { id: "2", name: "B" },
      ];
      const result = await controller.replace(payload);
      expect(table.bulkReplace).toHaveBeenCalledWith(payload);
      expect(table.replaceOne).not.toHaveBeenCalled();
      expect(result).toEqual({ matchedCount: 2, modifiedCount: 2 });
    });

    it("should call onWrite with replaceMany action for array", async () => {
      const ctx = createController();
      const spy = vi.spyOn(ctx.controller as any, "onWrite");
      const payload = [{ id: "1", name: "A" }];
      await ctx.controller.replace(payload);
      expect(spy).toHaveBeenCalledWith("replaceMany", payload);
    });

    it("should return 500 when onWrite returns undefined for array", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "onWrite").mockReturnValue(undefined);
      await expectHttpError(ctx.controller.replace([{ id: "1", name: "A" }]), 500);
    });
  });

  // ── PATCH / ───────────────────────────────────────────────────────

  describe("update", () => {
    it("should call table.updateOne", async () => {
      const result = await controller.update({ id: "1", name: "Patched" });
      expect(table.updateOne).toHaveBeenCalledWith({ id: "1", name: "Patched" });
      expect(result).toEqual({ matchedCount: 1, modifiedCount: 1 });
    });
  });

  // ── PATCH / (batch) ────────────────────────────────────────────────

  describe("update (batch)", () => {
    it("should call table.bulkUpdate for array payload", async () => {
      const payload = [
        { id: "1", name: "X" },
        { id: "2", name: "Y" },
      ];
      const result = await controller.update(payload);
      expect(table.bulkUpdate).toHaveBeenCalledWith(payload);
      expect(table.updateOne).not.toHaveBeenCalled();
      expect(result).toEqual({ matchedCount: 2, modifiedCount: 2 });
    });

    it("should call onWrite with updateMany action for array", async () => {
      const ctx = createController();
      const spy = vi.spyOn(ctx.controller as any, "onWrite");
      const payload = [{ id: "1", name: "X" }];
      await ctx.controller.update(payload);
      expect(spy).toHaveBeenCalledWith("updateMany", payload);
    });

    it("should return 500 when onWrite returns undefined for array", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "onWrite").mockReturnValue(undefined);
      await expectHttpError(ctx.controller.update([{ id: "1", name: "X" }]), 500);
    });
  });

  // ── DELETE /:id ───────────────────────────────────────────────────

  describe("remove", () => {
    it("should call table.deleteOne", async () => {
      const result = await controller.remove("123");
      expect(table.deleteOne).toHaveBeenCalledWith("123");
      expect(result).toEqual({ deletedCount: 1 });
    });

    it("should return 404 when nothing deleted", async () => {
      table.deleteOne.mockResolvedValue({ deletedCount: 0 });
      await expectHttpError(controller.remove("999"), 404);
    });

    it("should return 500 when onRemove returns undefined", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "onRemove").mockReturnValue(undefined);
      await expectHttpError(ctx.controller.remove("123"), 500);
    });
  });

  // ── DELETE / (composite key) ───────────────────────────────────────

  describe("removeComposite", () => {
    it("should delete by composite ID from query params", async () => {
      const ctx = createController({ primaryKeys: ["taskId", "tagId"] });
      const result = await ctx.controller.removeComposite({ taskId: "5", tagId: "1" });
      expect(ctx.table.deleteOne).toHaveBeenCalledWith({ taskId: "5", tagId: "1" });
      expect(result).toEqual({ deletedCount: 1 });
    });

    it("should delete by compound unique index from query params", async () => {
      const ctx = createController({
        indexes: new Map([
          [
            "email_tenant",
            {
              key: "email_tenant",
              name: "email_tenant",
              type: "unique",
              fields: [
                { name: "email", sort: "asc" },
                { name: "tenantId", sort: "asc" },
              ],
            },
          ],
        ]),
      });
      const result = await ctx.controller.removeComposite({ email: "alice", tenantId: "T1" });
      expect(ctx.table.deleteOne).toHaveBeenCalledWith({ email: "alice", tenantId: "T1" });
      expect(result).toEqual({ deletedCount: 1 });
    });

    it("should return 400 when query params match no composite key or unique index", async () => {
      const ctx = createController({ primaryKeys: ["taskId", "tagId"] });
      await expectHttpError(ctx.controller.removeComposite({ taskId: "5" }), 400);
    });

    it("should return 400 when query params match no identification (PK or unique index)", async () => {
      await expectHttpError(controller.removeComposite({ unknown: "x" }), 400);
    });

    it("should return 404 when nothing deleted", async () => {
      const ctx = createController({
        primaryKeys: ["taskId", "tagId"],
        deleteOne: vi.fn().mockResolvedValue({ deletedCount: 0 }),
      });
      await expectHttpError(ctx.controller.removeComposite({ taskId: "5", tagId: "1" }), 404);
    });

    it("should call onRemove hook with id object", async () => {
      const ctx = createController({ primaryKeys: ["taskId", "tagId"] });
      const spy = vi.spyOn(ctx.controller as any, "onRemove");
      await ctx.controller.removeComposite({ taskId: "5", tagId: "1" });
      expect(spy).toHaveBeenCalledWith({ taskId: "5", tagId: "1" });
    });
  });

  // ── GET /meta ─────────────────────────────────────────────────────

  describe("meta", () => {
    it("should return table metadata", async () => {
      const result = await controller.meta();
      expect(result.searchable).toBe(false);
      expect(result.vectorSearchable).toBe(false);
      expect(result.searchIndexes).toEqual([]);
      expect(result.preferredId).toEqual(["id"]);
      expect(result.type).toBeDefined();
      expect(result.type.$v).toBe(2);
    });

    // What a client sees for a vector-only table: the index picker still lists
    // the vector index, the search box stays off.
    it("reports a vector-only table as vector-searchable but not searchable", async () => {
      const ctx = createController();
      ctx.table.isSearchable.mockReturnValue(false);
      ctx.table.isVectorSearchable.mockReturnValue(true);
      ctx.table.getSearchIndexes.mockReturnValue([{ name: "embedding", type: "vector" }]);
      const result = await ctx.controller.meta();
      expect(result.searchable).toBe(false);
      expect(result.vectorSearchable).toBe(true);
      expect(result.searchIndexes).toEqual([{ name: "embedding", type: "vector" }]);
    });

    it("should return configured preferred ID fields", async () => {
      const ctx = createController({ preferredId: ["slug"] });
      const result = await ctx.controller.meta();
      expect(result.primaryKeys).toEqual(["id"]);
      expect(result.preferredId).toEqual(["slug"]);
    });

    it("should permit async overrides", async () => {
      class AsyncMetaController extends AsDbController {
        override async meta() {
          const base = await super.meta();
          return { ...base, searchable: true };
        }
      }
      const ctx = createController();
      const asyncController = new AsyncMetaController((ctx as any).app, ctx.table as any);
      const result = await asyncController.meta();
      expect(result.searchable).toBe(true);
    });
  });

  // ── Hook overrides ────────────────────────────────────────────────

  describe("hooks", () => {
    it("should allow transformFilter override", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "transformFilter").mockReturnValue({ tenant: "abc" });
      await ctx.controller.query("/query?name=Alice");
      const call = ctx.table.findMany.mock.calls[0][0];
      expect(call.filter).toEqual({ tenant: "abc" });
    });

    it("should allow transformProjection override", async () => {
      const ctx = createController();
      const spy = vi
        .spyOn(ctx.controller as any, "transformProjection")
        .mockReturnValue(["id", "name"]);
      await ctx.controller.query("/query?");
      expect(spy).toHaveBeenCalled();
      const call = ctx.table.findMany.mock.calls[0][0];
      expect(call.controls.$select).toEqual(["id", "name"]);
    });

    it("should re-add preferred ID fields after transformProjection override", async () => {
      const ctx = createController({ preferredId: ["slug"] });
      vi.spyOn(ctx.controller as any, "transformProjection").mockReturnValue(["name"]);
      await ctx.controller.query("/query?");
      const call = ctx.table.findMany.mock.calls[0][0];
      expect(call.controls.$select).toEqual(["name", "slug"]);
    });

    it("should await async transformFilter overrides", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "transformFilter").mockResolvedValue({ tenant: "async" });
      await ctx.controller.query("/query?name=Alice");
      const call = ctx.table.findMany.mock.calls[0][0];
      expect(call.filter).toEqual({ tenant: "async" });
    });

    it("should await async transformProjection overrides", async () => {
      const ctx = createController();
      const spy = vi
        .spyOn(ctx.controller as any, "transformProjection")
        .mockResolvedValue(["id", "email"]);
      await ctx.controller.query("/query?");
      expect(spy).toHaveBeenCalled();
      const call = ctx.table.findMany.mock.calls[0][0];
      expect(call.controls.$select).toEqual(["id", "email"]);
    });

    it("should await async onWrite overrides", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "onWrite").mockResolvedValue({ name: "async-hook" });
      await ctx.controller.insert({ name: "Alice" });
      expect(ctx.table.insertOne).toHaveBeenCalledWith({ name: "async-hook" });
    });

    it("should await async onRemove overrides", async () => {
      const ctx = createController();
      vi.spyOn(ctx.controller as any, "onRemove").mockResolvedValue("resolved-id");
      await ctx.controller.remove("42");
      expect(ctx.table.deleteOne).toHaveBeenCalledWith("resolved-id");
    });
  });
});
