import { DbSpace } from "@atscript/db";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { defineViaDepthLimitCases } from "../../../../db/test-kit/via-depth-limit-cases";
import { prepareFixtures } from "./test-utils";

// `@db.depth.limit` on `@db.rel.via` nested writes (since 0.1.199), against a
// real MongoDB (mongodb-memory-server): an entry links by the target table's
// own primary key.

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/via-depth.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("via_depth_limit");
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

beforeEach(async () => {
  await db.dropDatabase();
  space = new DbSpace(() => new MongoAdapter(db, client));
  for (const type of Object.values(fx).filter((v) => typeof v === "function")) {
    const adapter = space.getAdapter(type as never);
    await adapter.ensureTable();
    await adapter.syncIndexes();
  }
});

defineViaDepthLimitCases(() => ({ fx, space }));
