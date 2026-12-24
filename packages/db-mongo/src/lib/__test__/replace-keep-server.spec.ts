import { randomBytes } from "node:crypto";
import { DbSpace } from "@atscript/db";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe } from "vite-plus/test";

import { replaceKeepCases, STORED } from "../../../../db/src/__test__/replace-keep-cases";
import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// On MongoDB itself (mongodb-memory-server): the replace is a `$replaceWith` pipeline.

let server: any;
let client: MongoClient;
let db: Db;
let fx: Record<string, any>;
let docs: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/replace-keep.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("replace_keep");
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

beforeEach(async () => {
  await db.dropDatabase();
  const space = new DbSpace(() => new MongoAdapter(db, client), {
    encryption: { defaultKeyId: "k", keys: { k: randomBytes(32) } },
  });
  await (space.getTable(fx.RkOwner) as any).insertMany([
    { id: 1, name: "o1" },
    { id: 2, name: "o2" },
  ]);
  docs = space.getTable(fx.RkDoc);
  await docs.insertOne(structuredClone(STORED));
});

describe("[mongodb] replace with `keep`", () => {
  replaceKeepCases(() => docs);
});
