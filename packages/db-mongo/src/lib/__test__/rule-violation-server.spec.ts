import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// A document the validator of a collection refuses is a `RULE_VIOLATION` on
// every write path (mongodb-memory-server).

let server: any;
let client: MongoClient;
let users: any;

const row = (id: number, handle = `h${id}`) => ({
  id,
  email: `${id}@x.io`,
  handle,
  payload: { ref: `R${id}` },
});

beforeAll(async () => {
  await prepareFixtures();
  const { DkUser } = (await import("./fixtures/dup-key.as")) as any;
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  const db = client.db("rule_violation");
  const space = new DbSpace(() => new MongoAdapter(db, client));
  await new SchemaSync(space).run([DkUser], { force: true });
  await db.command({ collMod: "dk_users", validator: { handle: { $ne: "none" } } });
  users = space.getTable(DkUser);
  await users.insertOne(row(1));
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

it.each<[string, () => Promise<unknown>]>([
  ["insertOne", () => users.insertOne(row(2, "none"))],
  ["insertMany", () => users.insertMany([row(2, "none"), row(3)])],
  [
    "an insert that skips the rows that exist",
    () => users.insertMany([row(1), row(2, "none")], { onConflict: "ignore" }),
  ],
  ["updateOne", () => users.updateOne({ id: 1, handle: "none" })],
  ["bulkUpdate", () => users.bulkUpdate([{ id: 1, handle: "none" }])],
  ["updateMany", () => users.updateMany({ id: 1 }, { handle: "none" })],
  ["replaceOne", () => users.replaceOne(row(1, "none"))],
])("%s: RULE_VIOLATION", async (_name, write) => {
  await expect(write()).rejects.toMatchObject({
    code: "RULE_VIOLATION",
    errors: [{ path: "", message: expect.stringContaining("failed validation") }],
    cause: expect.any(Error),
  });
  expect((await users.findById(1)).handle).toBe("h1");
});
