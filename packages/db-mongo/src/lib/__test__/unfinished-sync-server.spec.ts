import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Collection, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// A run that fails or dies half-way (mongodb-memory-server). MongoDB cannot
// be asked for its columns: which documents have the new names is unknown.

let server: any;
let client: MongoClient;
let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/unfinished-sync.as");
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

let count = 0;

/**
 * A fresh database synced with `model` and `rows` in its collection, next to
 * `us_peers` with rows that a unique index refuses.
 */
async function seeded(model: any, collection: string, rows: object[]) {
  const db = client.db(`unfinished_${++count}`);
  const sync = new SchemaSync(new DbSpace(() => new MongoAdapter(db, client)));
  const syncBoth = (type: any, peer: any) => sync.run([type, peer], { onError: "silent" });
  const run = (type: any) => syncBoth(type, fx.UsPeer);
  expect((await run(model)).status).toBe("synced");
  const raw: Collection = db.collection(collection);
  await raw.insertMany(rows.map((r) => ({ ...r })));
  await db.collection("us_peers").insertMany([
    { id: 1, name: "same" },
    { id: 2, name: "same" },
  ]);
  const docs = () =>
    raw
      .find({}, { projection: { _id: 0 } })
      .sort({ id: 1 })
      .toArray();
  /**
   * A run of `type` that does not finish: `us_peers` fails, and `type` as well
   * after `updates` calls of `updateMany`.
   */
  const fail = async (type: any, updates = Infinity) => {
    let left = updates;
    const proto = raw.constructor.prototype;
    const real = proto.updateMany;
    const spy = vi.spyOn(proto, "updateMany").mockImplementation(function (
      this: Collection,
      ...args: any[]
    ) {
      if (this.collectionName === collection && left-- <= 0) throw new Error("connection lost");
      return real.apply(this, args);
    } as any);
    const failed = await syncBoth(type, fx.UsPeerUnique);
    spy.mockRestore();
    expect(failed.status).toBe("failed");
  };
  return { raw, run, docs, fail };
}

const ROWS = [
  { id: 1, code: "a" },
  { id: 2, code: "b" },
  { id: 3, code: "c" },
];
const under = (name: string) => ROWS.map(({ id, code }) => ({ id, [name]: code }));

describe("[mongo] a sync that did not finish", () => {
  it("renames a required field with a unique index", async () => {
    const { raw, run, docs } = await seeded(fx.UsUniqueOld, "us_items", ROWS);
    expect((await run(fx.UsUniqueNew)).status).toBe("synced");
    expect(await docs()).toEqual(under("sku"));
    const unique = (await raw.indexes()).filter((i) => i.unique && !i.name!.includes("pk"));
    expect(unique.map((i) => i.key)).toEqual([{ sku: 1 }]);
  });

  it.each([
    ["none of the documents were renamed", ROWS],
    ["some of them were", [{ id: 1, sku: "a" }, ...ROWS.slice(1)]],
    ["all of them were", under("sku")],
  ])("any next model finds the values when %s", async (_, state) => {
    for (const [model, field] of [
      [fx.UsUniqueOld, "code"],
      [fx.UsUniqueNew, "sku"],
      [fx.UsUniqueThird, "article"],
    ] as const) {
      const { raw, run, docs, fail } = await seeded(fx.UsUniqueOld, "us_items", ROWS);
      await fail(fx.UsUniqueNew, 0);
      await raw.dropIndexes();
      await raw.deleteMany({});
      await raw.insertMany(state.map((r) => ({ ...r })));

      expect((await run(model)).status).toBe("synced");
      expect(await docs()).toEqual(under(field));
      expect((await run(model)).status).toBe("up-to-date");
    }
  });

  it("back and forth without ever finishing, then a third model", async () => {
    const { run, docs, fail } = await seeded(fx.UsUniqueOld, "us_items", ROWS);
    await fail(fx.UsUniqueNew, 0);
    await fail(fx.UsUniqueNew, 1);
    await fail(fx.UsUniqueOld, 1);
    await fail(fx.UsUniqueNew);
    await fail(fx.UsUniqueOld, 0);
    await fail(fx.UsUniqueNew, 2);
    expect((await run(fx.UsUniqueThird)).status).toBe("synced");
    expect(await docs()).toEqual(under("article"));
  });

  it("an object keeps its content, whether it was renamed or not", async () => {
    for (const updates of [0, 1]) {
      for (const [model, field] of [
        [fx.UsPersonOld, "address"],
        [fx.UsPersonThird, "location"],
      ] as const) {
        const { run, docs, fail } = await seeded(fx.UsPersonOld, "us_people", [
          { id: 1, address: { city: "Oslo" } },
        ]);
        await fail(fx.UsPersonNew, updates);
        expect((await run(model)).status).toBe("synced");
        expect(await docs()).toEqual([{ id: 1, [field]: { city: "Oslo" } }]);
      }
    }
  });

  it("a table that was finished keeps its values when another one goes on failing", async () => {
    const { raw, run, docs, fail } = await seeded(fx.UsOld, "us_items", [{ id: 1, code: "a" }]);
    await fail(fx.UsNew);
    await fail(fx.UsBoth);
    await raw.updateOne({ id: 1 }, { $set: { code: "own" } });
    await fail(fx.UsBoth);
    expect(await docs()).toEqual([{ id: 1, sku: "a", code: "own" }]);
    expect((await run(fx.UsOld)).status).toBe("synced");
    expect(await docs()).toEqual([{ id: 1, code: "own" }]);
  });
});
