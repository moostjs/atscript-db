import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// A `@db.mongo.capped` table on a replica set, whose transactions refuse writes to it.
let server: any;
let client: MongoClient;
let space: DbSpace;
let fx: Record<string, any>;
const table = (type: string) => space.getTable(fx[type]) as any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/capped.as");
  const core = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await core.MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ launchTimeout: 60_000 }],
  });
  client = new MC(server.getUri());
  await client.connect();
  space = new DbSpace(() => new MongoAdapter(client.db("capped"), client));
  await new SchemaSync(space).run([fx.CpDevice, fx.CpLog, fx.CpNote]);
  await table("CpDevice").insertOne({ id: 1 });
}, 120_000);

afterAll(async () => {
  await client?.close();
  await server?.stop();
});

// WHY: a batch opened a transaction: `Writes in transactions are not allowed on capped collections`.
it("a batch of rows is inserted", async () => {
  const rows = [
    { id: 1, text: "a", deviceId: 1 },
    { id: 2, text: "b" },
  ];
  expect(await table("CpLog").insertMany(rows)).toMatchObject({ insertedCount: 2 });
  await table("CpLog").insertOne({ id: 3, text: "c", deviceId: 1 });
  expect(await table("CpLog").count()).toBe(3);
  // (its foreign keys are still checked)
  await expect(
    table("CpLog").insertMany([
      { id: 4, text: "d" },
      { id: 5, text: "e", deviceId: 9 },
    ]),
  ).rejects.toMatchObject({ code: "FK_VIOLATION" });
  expect(await table("CpLog").count()).toBe(3);
});

it("inside a transaction, or with rows of another table, it stays an error", async () => {
  const refused = /not allowed on capped collections|capped collection/i;
  const rows = [
    { id: 10, text: "a" },
    { id: 11, text: "b" },
  ];
  const logs = table("CpLog");
  await expect(logs.dbAdapter.withTransaction(() => logs.insertMany(rows))).rejects.toThrow(
    refused,
  );
  await expect(
    logs.insertMany([
      { id: 12, text: "c", notes: [{ id: 1 }] },
      { id: 13, text: "d" },
    ]),
  ).rejects.toThrow(refused);
  expect(await logs.count({ filter: { id: { $gte: 10 } } })).toBe(0);
  expect(await table("CpNote").count()).toBe(0);
});
