import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Round trips per call against a single-node replica set (transactions run),
// counted as the data commands the client sends (since 0.1.216).

let replSet: any;
let client: MongoClient;
let space: DbSpace;
let fx: Record<string, any>;
const commands: string[] = [];
const DATA = new Set(["find", "aggregate", "insert", "update", "delete", "commitTransaction"]);
/** The data commands since the last call (resets the log). */
const sent = () => commands.splice(0);

const t = (type: unknown) => space.getTable(type as never) as any;
const ids = async (type: unknown) =>
  ((await t(type).findMany({ filter: {}, controls: { $sort: { _id: 1 } } })) as any[]).map(
    (r) => r._id,
  );

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/round-trips.as");
  const { MongoMemoryReplSet } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ launchTimeout: 60_000 }],
  });
  client = new MC(replSet.getUri(), { monitorCommands: true });
  client.on("commandStarted", (e) => {
    if (DATA.has(e.commandName)) commands.push(e.commandName);
  });
  await client.connect();
}, 120_000);

afterAll(async () => {
  if (client) await client.close();
  if (replSet) await replSet.stop();
});

beforeEach(async () => {
  const db = client.db("round_trips");
  await db.dropDatabase();
  space = new DbSpace(() => new MongoAdapter(db, client));
  const types = [fx.RtUser, fx.RtOrg, fx.RtMember, fx.RtHandle];
  expect((await new SchemaSync(space).run(types, { force: true })).status).toBe("synced");
  // "abc" / "o1" is the `_id` of one document AND the unique value of another
  await t(fx.RtUser).insertMany([
    { _id: "abc", email: "a@x", tenant: "t1" },
    { _id: "zz", email: "abc", tenant: "t2" },
  ]);
  await t(fx.RtOrg).insertMany([
    { _id: "o1", code: "acme" },
    { _id: "o2", code: "o1" },
  ]);
  await t(fx.RtMember).insertMany([
    { _id: 1, orgId: "o1" },
    { _id: 2, orgId: "o2" },
  ]);
  sent();
});

describe("[mongo] deleteOne by an id that fits `_id` and a unique index", () => {
  it("by `_id`: one delete, no transaction", async () => {
    // WHY: the document the key names is the one the pin picks — 1 command
    // instead of find + delete + commitTransaction.
    expect(await t(fx.RtUser).deleteOne("abc")).toEqual({ deletedCount: 1 });
    expect(sent()).toEqual(["delete"]);
    expect(await ids(fx.RtUser)).toEqual(["zz"]);
  });

  it("by the unique key and under a scope: the key-first miss, then the pinned transaction", async () => {
    // WHY: a key-first miss falls back to the old path unchanged (+1 command).
    expect(await t(fx.RtUser).deleteOne("a@x")).toEqual({ deletedCount: 1 });
    expect(sent()).toEqual(["delete", "find", "delete", "commitTransaction"]);
    expect(await ids(fx.RtUser)).toEqual(["zz"]);
    await t(fx.RtUser).insertOne({ _id: "abc", email: "a@x", tenant: "t1" });
    sent();
    expect(await t(fx.RtUser).deleteOne("abc", { scope: { tenant: "t2" } })).toEqual({
      deletedCount: 1,
    });
    expect(sent()).toEqual(["delete", "find", "delete", "commitTransaction"]);
    expect(await ids(fx.RtUser)).toEqual(["abc"]);
  });

  it("a collection the core cascades into keeps the pinned transaction", async () => {
    // WHY: the core cascade must run for the document the delete targets;
    // contrast: the same kind of id on a collection nothing references.
    expect(await t(fx.RtOrg).deleteOne("o1")).toEqual({ deletedCount: 1 });
    expect(sent()).toContain("commitTransaction");
    expect(await ids(fx.RtOrg)).toEqual(["o2"]);
    expect(await ids(fx.RtMember)).toEqual([2]);
    sent();
    await t(fx.RtUser).deleteOne("abc");
    expect(sent()).toEqual(["delete"]);
  });
});

describe("[mongo] insertOne with onConflict: ignore", () => {
  it("one document is one insert — no transaction, inserted or skipped", async () => {
    // WHY: a one-document insert is atomic on its own: no key pre-check and no
    // commit around it (find + insert + commitTransaction before).
    const users = t(fx.RtUser);
    const doc = { _id: "n1", email: "n@x", tenant: "t1" };
    expect(await users.insertOne(doc, { onConflict: "ignore" })).toEqual({
      insertedId: "n1",
      conflict: false,
    });
    expect(sent()).toEqual(["insert"]);
    expect(await users.insertOne({ ...doc, _id: "n2" }, { onConflict: "ignore" })).toEqual({
      conflict: true,
    });
    expect(sent()).toEqual(["insert"]);
    expect(await ids(fx.RtUser)).toEqual(["abc", "n1", "zz"]);
  });

  it("a one-document collision on a case-insensitive unique value is skipped", async () => {
    // WHY: outside a transaction a duplicate key marks the document skipped;
    // the in-transaction path took for every call threw CONFLICT here (its
    // plain-equality key lookup misses a collation-equal value).
    const handles = t(fx.RtHandle);
    await handles.insertOne({ _id: "h1", handle: "ann" });
    expect(await handles.insertOne({ _id: "h2", handle: "ANN" }, { onConflict: "ignore" })).toEqual(
      { conflict: true },
    );
    expect(await ids(fx.RtHandle)).toEqual(["h1"]);
  });
});
