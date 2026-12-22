import { DbSpace } from "@atscript/db";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// The first allocation of a `@db.default.increment` counter
// (mongodb-memory-server): it continues after the stored maximum or from the
// start value, whatever the batch size and however many inserts run at once.

let server: any;
let client: MongoClient;
let db: Db;
let fx: Record<string, any>;
let n = 0;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/increment-counter.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

// a fresh counter per test
beforeEach(() => {
  db = client.db(`increment_${n++}`);
});

async function tableOf(type: any) {
  const table = new DbSpace(() => new MongoAdapter(db, client)).getTable(type);
  await table.ensureTable();
  await table.syncIndexes();
  return table as any;
}

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

describe("MongoDB — the first values of an increment counter", () => {
  it("a first batch continues after the ids already stored", async () => {
    const table = await tableOf(fx.IcPlain);
    await table.insertMany([{ id: 1 }, { id: 2 }]);
    const { insertedIds } = await table.insertMany([{}, {}, {}]);
    expect(insertedIds).toEqual([3, 4, 5]);
    expect((await table.insertOne({})).insertedId).toBe(6);
  });

  it("a first batch larger than the start value begins at the start value", async () => {
    const table = await tableOf(fx.IcStart);
    const { insertedIds } = await table.insertMany(range(0, 1500).map(() => ({})));
    expect(insertedIds).toEqual(range(1000, 1500));
  });

  it.each([
    ["IcPlain", 0, 1],
    ["IcStart", 0, 1000],
    ["IcPlain", 3, 4],
  ])(
    "%s with %i rows: parallel first inserts get distinct values from %i",
    async (type, rows, from) => {
      const table = await tableOf(fx[type]);
      if (rows > 0) await table.insertMany(range(1, rows).map((id) => ({ id })));
      for (let round = 0; round < 10; round++) {
        await db.collection("__atscript_counters").deleteMany({});
        await table.deleteMany({ id: { $gt: rows } });
        const results = await Promise.all(range(0, 8).map(() => table.insertOne({})));
        const ids = results.map((r) => r.insertedId).toSorted((a, b) => a - b);
        expect(ids).toEqual(range(from, 8));
      }
    },
  );
});
