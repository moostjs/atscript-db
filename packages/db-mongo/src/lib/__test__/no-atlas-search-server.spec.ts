import { DbSpace } from "@atscript/db";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// A server without Atlas Search (mongodb-memory-server is one): sync said `synced` in silence, and
// the search failed with a raw `MongoServerError`.
let server: MongoMemoryServer;
let client: MongoClient;
let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = {
    ...(await import("./fixtures/search-collection.as")),
    ...(await import("./fixtures/perf-paths.as")),
  };
  server = await MongoMemoryServer.create();
  client = await new MongoClient(server.getUri()).connect();
}, 60_000);

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

it("a sync warns once per table and skips its search indexes", async () => {
  const logger = { debug() {}, log() {}, info() {}, error() {}, warn: vi.fn() };
  const db = client.db("no_atlas");
  const space = new DbSpace(() => new MongoAdapter(db, client), { logger } as never);
  const sync = async (name: string) => {
    logger.warn.mockClear();
    const adapter = space.getAdapter(fx[name] as never);
    await adapter.ensureTable();
    await adapter.syncIndexes();
    return logger.warn.mock.calls.flat();
  };
  expect(await sync("PfNamed")).toEqual([
    '[atscript-db-mongo] "pf_named": the search indexes "about", "nested" are skipped, this server has no Atlas Search',
  ]);
  expect(await sync("SearchDoc")).toHaveLength(1);
  expect(await sync("Article")).toEqual([]);
});

it("a text or vector search is NOT_SUPPORTED", async () => {
  const space = new DbSpace(() => new MongoAdapter(client.db("no_atlas"), client));
  const docs = space.getTable(fx.SearchDoc) as any;
  const named = space.getTable(fx.PfNamed) as any;
  const all = { controls: { $limit: 1 } };
  for (const search of [
    () => docs.search("a"),
    () => docs.searchWithCount("a", all),
    () => docs.aggregate({ controls: { $groupBy: ["title"], $select: ["title"], $search: "a" } }),
    () => named.vectorSearch("about", [1, 2, 3]),
    () => named.vectorSearchWithCount("about", [1, 2, 3], all),
  ]) {
    await expect(search(), String(search)).rejects.toMatchObject({
      code: "NOT_SUPPORTED",
      errors: [
        {
          message:
            "Text and vector search need Atlas Search, which this MongoDB server does not have",
        },
      ],
    });
  }
});
