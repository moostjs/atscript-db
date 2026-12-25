import { DbSpace } from "@atscript/db";
import { ObjectId } from "mongodb";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Writes of `mongo.objectId` values (mongodb-memory-server): the array
// operators store and compare what a create stores, a null key names no row,
// a required foreign key may come from the nested related row, and an empty
// batch asks nothing of the server.

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let fx: Record<string, any>;

const id = (n: number) => `665fa000000000000000000${n}`;
const oid = (n: number) => new ObjectId(id(n));
const T = (name: string) => space.getTable(fx[name] as never) as any;
const stored = (n: number) => db.collection<any>("ow_jots").findOne({ _id: oid(n) });
const refused = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: any) => e,
  );

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/object-id-writes.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("object_id_writes");
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

beforeEach(async () => {
  await db.dropDatabase();
  space = new DbSpace(() => new MongoAdapter(db, client));
  for (const type of [fx.OwJot, fx.OwLabel, fx.OwTeam, fx.OwMember, fx.OwGauge]) {
    const adapter = space.getAdapter(type as never);
    await adapter.ensureTable();
    await adapter.syncIndexes();
  }
  await T("OwJot").insertMany([
    { _id: id(1), slug: "one", seen: [id(1), id(2)], marks: [id(1)] },
    { _id: id(2), slug: "two" },
  ]);
});

describe("array operators on mongo.objectId[]", () => {
  const patch = (n: number, change: object) => T("OwJot").updateOne({ _id: id(n), ...change });

  it("$remove finds the stored ids", async () => {
    expect(await patch(1, { seen: { $remove: [id(1)] } })).toMatchObject({ modifiedCount: 1 });
    expect((await stored(1)).seen).toEqual([oid(2)]);
  });

  it("$insert, $upsert, $replace and a plain list store what a create stores", async () => {
    await patch(2, { seen: { $insert: [id(3)] } });
    expect((await stored(2)).seen).toEqual([oid(3)]);
    await patch(2, { seen: { $upsert: [id(3), id(4)] } });
    expect((await stored(2)).seen).toEqual([oid(3), oid(4)]);
    await patch(2, { seen: { $replace: [id(5)] } });
    expect((await stored(2)).seen).toEqual([oid(5)]);
    await patch(2, { seen: [id(6)], parentId: id(1) });
    expect(await stored(2)).toMatchObject({ seen: [oid(6)], parentId: oid(1) });
  });

  it("$insert into a list of unique items skips a stored id", async () => {
    await patch(1, { marks: { $insert: [id(1), id(2)] } });
    expect((await stored(1)).marks).toEqual([oid(1), oid(2)]);
  });

  it("updateMany and bulkUpdate alike", async () => {
    await T("OwJot").updateMany({ slug: "one" }, { seen: { $remove: [id(1)] } });
    expect((await stored(1)).seen).toEqual([oid(2)]);
    await T("OwJot").bulkUpdate([
      { _id: id(1), seen: { $insert: [id(7)] } },
      { _id: id(2), seen: { $insert: [id(8)] } },
    ]);
    expect((await stored(1)).seen).toEqual([oid(2), oid(7)]);
    expect((await stored(2)).seen).toEqual([oid(8)]);
  });

  it("an id inside a nested object is stored the same by a create and a patch", async () => {
    await T("OwJot").insertOne({ _id: id(3), slug: "three", parts: { ref: id(1), refs: [id(1)] } });
    await patch(2, { parts: { ref: id(1), refs: [id(1)] } });
    const created = (await stored(3)).parts;
    expect((await stored(2)).parts).toEqual(created);
    await patch(2, { parts: { ref: id(1), refs: { $insert: [id(1)] } } });
    expect((await stored(2)).parts.refs).toEqual([...created.refs, ...created.refs]);
  });
});

describe("a null key", () => {
  it("names no row: a replace finds it by its unique field and keeps its _id", async () => {
    expect(await T("OwJot").replaceOne({ _id: null, slug: "two", text: "new" })).toEqual({
      matchedCount: 1,
      modifiedCount: 1,
    });
    expect(await stored(2)).toEqual({ _id: oid(2), slug: "two", text: "new" });
    expect(await db.collection("ow_jots").countDocuments()).toBe(2);
  });

  it("is a new key on an insert", async () => {
    const { insertedId } = await T("OwJot").insertOne({ _id: null, slug: "three" });
    expect(insertedId).toMatch(/^[0-9a-f]{24}$/);
    expect(await T("OwJot").findById(insertedId)).toMatchObject({ slug: "three" });
  });

  it("is never made an id", () => {
    for (const name of ["OwJot", "OwGauge", "OwTeam"]) {
      const adapter = space.getAdapter(fx[name] as never) as MongoAdapter;
      const field = T(name).flatMap.get(name === "OwTeam" ? "name" : "_id");
      expect(adapter.prepareId(null, field)).toBeNull();
      expect(adapter.prepareId(undefined, field)).toBeUndefined();
      expect(adapter.prepareIdFromIdType(null as never)).toBeNull();
    }
  });
});

describe("an ObjectId instance as an id", () => {
  it("addresses the document in every place that takes an id", async () => {
    expect(await T("OwJot").findById(oid(1))).toMatchObject({ slug: "one" });
    expect(await T("OwJot").findById({ _id: oid(1) })).toMatchObject({ slug: "one" });
    expect(await T("OwJot").findById(oid(9))).toBeNull();
    expect(await T("OwJot").deleteOne(oid(1))).toEqual({ deletedCount: 1 });
    expect(await stored(1)).toBeNull();
    expect(await T("OwJot").count()).toBe(1);
  });

  it("an object of a class still names its row by its fields", async () => {
    class Jot {
      constructor(readonly slug: string) {}
    }
    expect(await T("OwJot").findById(new Jot("two"))).toMatchObject({ _id: id(2) });
  });
});

describe("a required foreign key of type mongo.objectId", () => {
  it("may be left out when the related row comes nested, like one of another type", async () => {
    await T("OwMember").insertOne({ id: 1, team: { id: 5, name: "t" } });
    expect(await T("OwMember").findById(1)).toMatchObject({ teamId: 5 });

    const jot = { _id: id(5), slug: "nested" };
    const { insertedId } = await T("OwLabel").insertOne({ name: "l", jot });
    expect(await T("OwLabel").findById(insertedId)).toMatchObject({ jotId: id(5) });
    expect((await stored(5)).slug).toBe("nested");

    await T("OwLabel").replaceOne({ _id: insertedId, name: "m", jot: { ...jot, slug: "n2" } });
    expect(await T("OwLabel").findById(insertedId)).toMatchObject({ name: "m", jotId: id(5) });
    expect((await stored(5)).slug).toBe("n2");
  });

  it("is refused when it is really missing", async () => {
    const paths = async (p: Promise<unknown>) =>
      (await refused(p))?.errors?.map((e: any) => e.path);
    expect(await paths(T("OwMember").insertOne({ id: 1 }))).toEqual(["teamId"]);
    expect(await paths(T("OwLabel").insertOne({ name: "l" }))).toEqual(["jotId"]);
    expect(await paths(T("OwLabel").insertOne({ name: "l", jotId: "nope" }))).toEqual(["jotId"]);
    const { insertedId } = await T("OwLabel").insertOne({ name: "l", jotId: id(1) });
    expect(await paths(T("OwLabel").replaceOne({ _id: insertedId, name: "m" }))).toEqual(["jotId"]);
  });
});

describe("empty batches", () => {
  it("insertMany, bulkUpdate and bulkReplace change nothing and ask nothing of the server", async () => {
    const collection = (space.getAdapter(fx.OwJot as never) as MongoAdapter).collection;
    const spies = [vi.spyOn(collection, "insertMany"), vi.spyOn(collection, "bulkWrite")];
    expect(await T("OwJot").insertMany([])).toEqual({ insertedCount: 0, insertedIds: [] });
    expect(await T("OwJot").bulkUpdate([])).toEqual({ matchedCount: 0, modifiedCount: 0 });
    expect(await T("OwJot").bulkReplace([])).toEqual({ matchedCount: 0, modifiedCount: 0 });
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});
