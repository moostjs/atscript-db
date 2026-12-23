/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { getMoostInfact, Inherit } from "moost";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { AsDbReadableController } from "../as-db-readable.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures } from "./test-utils";

// WHY: a misspelled `$index` is the caller's mistake. An ordinary table answers it
// like one with hidden or write-only fields does: 400, never a 500.
let fx: Record<string, any>;
let http: Awaited<ReturnType<typeof bootHttp>>;
let table: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/index-names.as");
  getMoostInfact()._cleanup();
  table = createSqlite(":memory:").getTable(fx.IndexNameDoc);
  await table.ensureTable();
  await table.syncIndexes();
  await table.insertMany([{ id: 1, title: "honey" }] as never);
  @TableController(table, "docs")
  @Inherit()
  class Docs extends AsDbReadableController<any> {}
  http = await bootHttp(Docs);
});

describe("an unknown index name on a table without sealed fields", () => {
  it.each([
    ["/query?$search=honey&$index=nope", "$index", 'Search index "nope" not found'],
    ["/pages?$search=honey&$index=nope", "$index", 'Search index "nope" not found'],
  ])("%s answers 400", async (url, path, message) => {
    const res = await http("GET", `/docs${url}`);
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.errors).toMatchObject([{ path, message }]);
  });

  it("the declared name and no name still search", async () => {
    for (const q of ["$search=honey&$index=title_idx", "$search=honey"]) {
      const res = await http("GET", `/docs/query?${q}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toHaveLength(1);
    }
  });

  // WHY: an empty name reached the adapter, and an engine that looks the name up
  // refused it.
  it("an empty name is no name", async () => {
    const search = vi.spyOn(table, "search");
    const counted = vi.spyOn(table, "searchWithCount");
    for (const index of ["$index=", "$index"]) {
      const res = await http("GET", `/docs/query?$search=honey&${index}`);
      expect(res.body, index).toHaveLength(1);
      expect((await http("GET", `/docs/pages?$search=honey&${index}`)).body.count).toBe(1);
    }
    for (const spy of [search, counted]) {
      expect(spy.mock.calls.map((args) => args[2])).toEqual([undefined, undefined]);
      for (const [, query] of spy.mock.calls as any[]) {
        expect(query.controls).not.toHaveProperty("$index");
      }
    }
  });
});
