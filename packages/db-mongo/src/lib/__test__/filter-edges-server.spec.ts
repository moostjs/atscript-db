import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Collection, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Values MongoDB reads differently from the other adapters
// (mongodb-memory-server): `$limit: 0`, a range against null, and a pattern
// the server refuses.

let server: any;
let client: MongoClient;
let space: DbSpace;
let raw: Collection<any>;
let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/filter-edges.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  const db = client.db("filter_edges");
  raw = db.collection("fe_items");
  space = new DbSpace(() => new MongoAdapter(db, client));
  const result = await new SchemaSync(space).run([fx.FeTeam, fx.FeItem, fx.FeTag, fx.FeItemTag], {
    force: true,
  });
  expect(result.status).toBe("synced");
  await space.getTable(fx.FeTeam).insertOne({ id: 1, name: "red" } as never);
  await space.getTable(fx.FeItem).insertMany([
    { id: 1, name: "alpha one", no: 11, label: "A", qty: 1, at: [0, 0], teamId: 1 },
    { id: 2, name: "alpha two", no: 12, label: "a", qty: null, at: [0.01, 0], teamId: 1 },
    { id: 3, name: "beta", no: 13, qty: 3, at: [0.02, 0] },
  ] as never);
  await space.getTable(fx.FeTag).insertOne({ id: 7, name: "hot" } as never);
  await space.getTable(fx.FeItemTag).insertOne({ id: 1, itemId: 1, tagId: 7 } as never);
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

const items = () => space.getTable(fx.FeItem) as any;
const inTeam = { team: { $some: { name: "red" } } };

describe("MongoDB — $limit: 0", () => {
  const none = { $limit: 0 };

  it("every page read answers no rows, without a query where there is nothing to count", async () => {
    const proto = Object.getPrototypeOf(raw);
    const spies = [vi.spyOn(proto, "find"), vi.spyOn(proto, "aggregate")];
    try {
      expect(await items().findMany({ filter: {}, controls: none })).toEqual([]);
      expect(await items().search("alpha", { filter: {}, controls: none })).toEqual([]);
      expect(await items().geoSearch([0, 0], { filter: {}, controls: none })).toEqual([]);
      expect(
        await items().aggregate({ filter: {}, controls: { ...none, $groupBy: ["qty"] } }),
      ).toEqual([]);
      expect(
        await items().aggregate({
          filter: { id: -1 },
          controls: { ...none, $select: [{ $fn: "count", $field: "*", $as: "n" }] },
        }),
      ).toEqual([]);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(await items().findMany({ filter: inTeam, controls: none })).toEqual([]);
  });

  it("a page with its count answers the count", async () => {
    const empty = (count: number) => ({ data: [], count });
    expect(await items().findManyWithCount({ filter: {}, controls: none })).toEqual(empty(3));
    expect(await items().findManyWithCount({ filter: inTeam, controls: none })).toEqual(empty(2));
    expect(await items().searchWithCount("alpha", { filter: {}, controls: none })).toEqual(
      empty(2),
    );
    expect(await items().geoSearchWithCount([0, 0], { filter: {}, controls: none })).toEqual(
      empty(3),
    );
  });

  it("a grouped read has no groups, its $count all of them", async () => {
    const grouped = (controls: object) =>
      items().aggregate({ filter: inTeam, controls: { ...controls, $groupBy: ["qty"] } });
    expect(await grouped(none)).toEqual([]);
    expect(await grouped({ ...none, $count: true })).toEqual([{ count: 2 }]);
  });

  it("a relation loaded with it is empty", async () => {
    const relations = ["team", "tags"];
    const load = async (controls: object) => {
      const $with = relations.map((name) => ({ name, filter: {}, controls }));
      const [row] = await items().findMany({ filter: { id: 1 }, controls: { $with } });
      return [row.team ?? null, row.tags];
    };
    expect(await load({})).toMatchObject([{ id: 1 }, [{ id: 7 }]]);
    expect(await load(none)).toEqual([null, []]);
    const teams = (await space.getTable(fx.FeTeam).findMany({
      filter: {},
      controls: { $with: [{ name: "items", filter: {}, controls: none }] },
    } as never)) as any[];
    expect(teams[0].items).toEqual([]);
  });
});

describe("MongoDB — a range against null", () => {
  it.each(["$gt", "$gte", "$lt", "$lte"])("%s: null matches no row", async (op) => {
    for (const filter of [{ qty: { [op]: null } }, { ...inTeam, qty: { [op]: null } }]) {
      expect(await items().findMany({ filter, controls: {} })).toEqual([]);
    }
    expect(await items().count({ filter: { $or: [{ qty: { [op]: null } }, { id: 3 }] } })).toBe(1);
  });
});

describe("MongoDB — $inc / $mul on a field that holds null", () => {
  it.each([
    [{ $inc: 2 }, 2],
    [{ $dec: 2 }, -2],
    [{ $mul: 3 }, 0],
  ])("%j counts it as 0, in updateOne and updateMany", async (op, stored) => {
    const table = items();
    try {
      for (const write of [
        () => table.updateOne({ id: 50, qty: op, name: "$no" }),
        () => table.updateMany({ id: 50 }, { qty: op, name: "$no" }),
      ]) {
        await table.insertOne({ id: 50, qty: null });
        expect(await write()).toMatchObject({ matchedCount: 1, modifiedCount: 1 });
        expect(await table.findById(50)).toMatchObject({ qty: stored, name: "$no" });
        await table.deleteOne(50);
      }
    } finally {
      await raw.deleteMany({ id: 50 });
    }
  });
});

describe("MongoDB — a pattern the server refuses", () => {
  const invalid = { code: "INVALID_QUERY", message: expect.stringContaining("$regex") };

  it.each(["(", "[a", "*x", "a\u0000b"])("is INVALID_QUERY on every path: %j", async (pattern) => {
    const filter = { name: { $regex: pattern } };
    await expect(items().findMany({ filter, controls: {} })).rejects.toMatchObject(invalid);
    await expect(items().findOne({ filter, controls: {} })).rejects.toMatchObject(invalid);
    await expect(items().count({ filter })).rejects.toMatchObject(invalid);
    await expect(items().findManyWithCount({ filter, controls: {} })).rejects.toMatchObject(
      invalid,
    );
    await expect(
      items().findMany({ filter: { ...inTeam, ...filter }, controls: {} }),
    ).rejects.toMatchObject(invalid);
    await expect(
      items().aggregate({ filter, controls: { $groupBy: ["qty"] } }),
    ).rejects.toMatchObject(invalid);
    await expect(items().updateMany(filter, { qty: 9 })).rejects.toMatchObject(invalid);
    await expect(items().deleteMany(filter)).rejects.toMatchObject(invalid);
  });

  it("over an integer field's text too", async () => {
    await expect(
      items().findMany({ filter: { no: { $regex: "(" } }, controls: {} }),
    ).rejects.toMatchObject(invalid);
  });

  it("PCRE a JavaScript RegExp does not know still works", async () => {
    const filter = { name: { $regex: "^(?i)ALPHA\\b(?>.*)" } };
    expect(await items().count({ filter })).toBe(2);
  });
});
