/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { getMoostInfact, Inherit } from "moost";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { AsDbReadableController } from "../as-db-readable.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures } from "./test-utils";

// WHY: a misspelled `$index` is the caller's mistake. An ordinary table answers it
// like one with hidden or write-only fields does: 400, never a 500.
let fx: Record<string, any>;
let http: Awaited<ReturnType<typeof bootHttp>>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/index-names.as");
});

beforeEach(async () => {
  getMoostInfact()._cleanup();
  const table = createSqlite(":memory:").getTable(fx.IndexNameDoc);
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
});
