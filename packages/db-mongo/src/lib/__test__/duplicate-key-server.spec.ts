import { DbError, DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Db, MongoClient } from "mongodb";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// A unique-index violation is a `DbError("CONFLICT")` on EVERY write path
// (mongodb-memory-server): insert and replace always mapped E11000, patch /
// update / updateMany / replaceMany used to let the raw `MongoServerError`
// escape (a 500 over HTTP instead of the 409 the other adapters answer).

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let fx: Record<string, any>;

const ROWS = [
  { id: 1, email: "a@x.io", handle: "a", payload: { ref: "R1" } },
  { id: 2, email: "b@x.io", handle: "b", payload: { ref: "R2" } },
  { id: 3, email: "c@x.io", handle: "c", payload: { ref: "R3" } },
];

async function conflictOf(fn: () => Promise<unknown>): Promise<DbError> {
  let error: unknown;
  try {
    await fn();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(DbError);
  expect((error as DbError).code).toBe("CONFLICT");
  return error as DbError;
}

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/dup-key.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("dup_key");
  space = new DbSpace(() => new MongoAdapter(db, client));
  const result = await new SchemaSync(space).run([fx.DkUser], { force: true });
  expect(result.status).toBe("synced");
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

beforeEach(async () => {
  await db.collection("dk_users").deleteMany({});
  await space.getTable(fx.DkUser).insertMany(structuredClone(ROWS) as never);
});

const table = () => space.getTable(fx.DkUser);
const rowsUnchanged = async () => {
  const rows = await table().findMany({ filter: {}, controls: { $sort: { id: 1 } } });
  expect(rows.map((r: any) => [r.id, r.email, r.handle, r.ref])).toEqual(
    ROWS.map((r) => [r.id, r.email, r.handle, r.payload.ref]),
  );
};

describe("MongoDB: duplicate keys are CONFLICT on every write path", () => {
  it("insertOne / insertMany (baseline)", async () => {
    await conflictOf(() => table().insertOne({ id: 9, email: "a@x.io" } as never));
    await conflictOf(() => table().insertMany([{ id: 9, email: "n@x.io", handle: "b" }] as never));
    await rowsUnchanged();
  });

  it("updateOne (native patch) — plain unique field, and a unique derived column", async () => {
    const plain = await conflictOf(() => table().updateOne({ id: 1, email: "b@x.io" } as never));
    expect(plain.errors[0]?.path).toBe("email");
    const derived = await conflictOf(() =>
      table().updateOne({ id: 1, payload: { ref: "R3" } } as never),
    );
    expect(derived.errors[0]?.path).toBe("payload.ref");
    await rowsUnchanged();
  });

  it("bulkUpdate — in input order, stopping at the duplicate", async () => {
    // A standalone server runs no transaction: the row before the duplicate
    // stays written, the row after it is never applied.
    const error = await conflictOf(() =>
      table().bulkUpdate([
        { id: 1, handle: "a1" },
        { id: 2, handle: "c" },
        { id: 3, handle: "z" },
      ] as never),
    );
    expect(error.errors[0]?.path).toBe("handle");
    const rows = await table().findMany({ filter: {}, controls: { $sort: { id: 1 } } });
    expect(rows.map((r: any) => r.handle)).toEqual(["a1", "b", "c"]);
  });

  it("replaceOne / bulkReplace", async () => {
    await conflictOf(() => table().replaceOne({ id: 1, email: "c@x.io", handle: "a" } as never));
    await conflictOf(() => table().bulkReplace([{ id: 2, email: "a@x.io", handle: "b" }] as never));
    await rowsUnchanged();
  });

  it("updateMany", async () => {
    // (Mongo applies updateMany per document — the rows before the duplicate
    // stay updated; only the error mapping is under test here.)
    await conflictOf(() =>
      table().updateMany({ id: { $in: [1, 2] } } as never, { handle: "z" } as never),
    );
  });

  it("replaceMany", async () => {
    await conflictOf(() =>
      table().replaceMany({ id: { $in: [1, 2] } } as never, { email: "same@x.io" } as never),
    );
  });

  // Why: a decimal is a Decimal128 (since 0.1.209) — the partial filter keeps
  // the rows holding a number, and two equal values collide whatever their scale.
  it("an optional decimal is unique among the rows holding one, by value", async () => {
    const index = (await db.collection("dk_users").indexes()).find((i) =>
      i.name?.endsWith("dk_credit"),
    );
    expect(index?.partialFilterExpression).toEqual({ credit: { $gte: -Infinity } });
    await table().insertOne({ id: 9, email: "n@x.io", credit: "1.5" } as never);
    const error = await conflictOf(() =>
      table().insertOne({ id: 10, email: "m@x.io", credit: "1.50" } as never),
    );
    expect(error.errors[0]?.path).toBe("credit");
    // the rows without a value (ROWS) coexist
    expect(await table().count({ filter: { credit: { $exists: false } } } as never)).toBe(3);
  });

  // Why: 0.1.207–0.1.208 filtered the decimal's index on text — a forced sync
  // (the upgrade note) rebuilds it on numbers.
  it("a sync that runs rebuilds the index an earlier version filtered on text", async () => {
    const indexes = db.collection("dk_users");
    const name = (await indexes.indexes()).find((i) => i.name?.endsWith("dk_credit"))!.name!;
    await indexes.dropIndex(name);
    await indexes.createIndex(
      { credit: 1 },
      { name, unique: true, partialFilterExpression: { credit: { $type: "string" } } },
    );
    const result = await new SchemaSync(space).run([fx.DkUser], { force: true });
    expect(result.entries[0]?.indexChanges).toEqual([{ name, action: "rebuild" }]);
    const rebuilt = (await indexes.indexes()).find((i) => i.name === name);
    expect(rebuilt?.partialFilterExpression).toEqual({ credit: { $gte: -Infinity } });
  });

  it("a non-conflicting write still goes through", async () => {
    expect(await table().updateOne({ id: 1, email: "a2@x.io" } as never)).toMatchObject({
      matchedCount: 1,
      modifiedCount: 1,
    });
    expect(await table().updateMany({ id: 3 } as never, { handle: "c3" } as never)).toMatchObject({
      matchedCount: 1,
    });
  });
});

describe("MongoDB: a duplicate on the adapter's own unique index names its field", () => {
  // `email` is unique through the `__pk` index the adapter creates for a
  // `@meta.id` beside an explicit `_id`. A bulk error carries no `keyPattern`,
  // so the field comes from the adapter's index of that name.
  const accounts = () => space.getTable(fx.DkAccount);

  beforeEach(async () => {
    await db.collection("dk_accounts").deleteMany({});
    await accounts().ensureTable();
    await accounts().syncIndexes();
    await accounts().insertMany([
      { _id: "a", email: "a@x.io" },
      { _id: "b", email: "taken" },
    ] as never);
  });

  it("bulkUpdate, updateOne and insertMany", async () => {
    const batched = await conflictOf(() =>
      accounts().bulkUpdate([
        { _id: "a", email: "taken" },
        { _id: "b", n: 1 },
      ] as never),
    );
    expect(batched.errors.map((e) => e.path)).toEqual(["email"]);
    const single = await conflictOf(() =>
      accounts().updateOne({ _id: "a", email: "taken" } as never),
    );
    expect(single.errors.map((e) => e.path)).toEqual(["email"]);
    const inserted = await conflictOf(() =>
      accounts().insertMany([{ _id: "c", email: "taken" }] as never),
    );
    expect(inserted.errors.map((e) => e.path)).toEqual(["email"]);
  });
});
