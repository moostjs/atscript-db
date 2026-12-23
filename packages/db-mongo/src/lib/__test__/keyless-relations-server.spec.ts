import { DbSpace } from "@atscript/db";
import type { MongoClient } from "mongodb";
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// `$with` on a collection without a primary key: each row gets its own
// related row (there is no key to select the rows again by).

let server: any;
let client: MongoClient;
let events: any;

beforeAll(async () => {
  await prepareFixtures();
  const fx = await import("./fixtures/keyless-relations.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  const space = new DbSpace(() => new MongoAdapter(client.db("keyless_relations"), client));
  await space.getTable(fx.KrOwner).insertMany([
    { id: 1, name: "one" },
    { id: 2, name: "two" },
  ]);
  events = space.getTable(fx.KrEvent);
  await events.insertMany([{ at: 1, ownerId: 1 }, { at: 2, ownerId: 2 }, { at: 3 }]);
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

describe("MongoDB: $with on a collection without a primary key", () => {
  it("gives every row its own related row", async () => {
    const rows = await events.findMany({
      filter: {},
      controls: { $sort: { at: 1 }, $with: [{ name: "owner" }] },
    });
    expect(rows.map((r: any) => r.owner?.name ?? null)).toEqual(["one", "two", null]);
  });

  it("also when $select leaves the join field out", async () => {
    const rows = await events.findMany({
      filter: {},
      controls: {
        $sort: { at: 1 },
        $select: ["at"],
        $with: [{ name: "owner", controls: { $select: ["name"] } }],
      },
    });
    expect(rows.map((r: any) => r.owner?.name ?? null)).toEqual(["one", "two", null]);
    expect(rows[0]).not.toHaveProperty("ownerId");
  });
});
