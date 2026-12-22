import { randomBytes } from "node:crypto";

import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// A view over part of a nested object (mongodb-memory-server): the undeclared
// fields of that object — a `@db.writeOnly` one included — are not in the
// stored view. The same rows as db-memory's `narrowed-view.spec`.

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let fx: Record<string, any>;

const FULL = {
  id: 1,
  title: "a",
  profile: {
    city: "Paris",
    pin: "1234",
    secret: "s3",
    note: "internal",
    address: { zip: "75001", street: "Rue X" },
  },
  extra: { kept: "k", hidden: "h" },
  settings: { theme: "dark", size: 2 },
  tags: [{ name: "x", rank: 1 }],
};
const BARE = {
  id: 2,
  title: "b",
  profile: { city: "Rome", pin: "9999", address: null },
  extra: null,
  tags: [],
};
const CITY_1 = {
  id: 1,
  title: "a",
  profile: { city: "Paris", address: { zip: "75001" } },
  extra: { kept: "k" },
};
const CITY_2 = { id: 2, title: "b", profile: { city: "Rome", address: null }, extra: null };

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/narrowed-view.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("narrowed_view");
  space = new DbSpace(() => new MongoAdapter(db, client), {
    encryption: { defaultKeyId: "k1", keys: { k1: randomBytes(32) } },
  });
  const result = await new SchemaSync(space).run(
    [fx.NvAccount, fx.NvCity, fx.NvSealed, fx.NvWhole, fx.NvGrouped],
    { force: true },
  );
  expect(result.status).toBe("synced");
  await space.getTable(fx.NvAccount).insertMany([FULL, BARE] as never);
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

const byId = { $sort: { id: 1 } } as const;

describe("MongoDB — a view over part of a nested object", () => {
  it("the stored view holds the declared fields only; a null object stays null", async () => {
    expect(
      await db
        .collection("nv_cities")
        .find({}, { sort: { id: 1 } })
        .toArray(),
    ).toEqual([CITY_1, CITY_2]);
  });

  it("reads, $select and exclusions stay inside the view", async () => {
    const view = space.getView(fx.NvCity);
    expect(await view.findMany({ filter: {}, controls: byId } as never)).toEqual([CITY_1, CITY_2]);
    expect(await view.findById(1)).toEqual(CITY_1);
    const read = ($select: unknown) =>
      view.findMany({ filter: {}, controls: { ...byId, $select } as never });
    expect(await read(["profile"])).toEqual([
      { profile: CITY_1.profile },
      { profile: CITY_2.profile },
    ]);
    expect(await read({ "profile.city": 0 })).toEqual([
      { ...CITY_1, profile: { address: { zip: "75001" } } },
      { ...CITY_2, profile: { address: null } },
    ]);
    expect(
      await view.findMany({ filter: { "profile.address.zip": "75001" }, controls: {} } as never),
    ).toEqual([CITY_1]);
  });

  it("an object missing in the document is null, never `{}`; so is one inside it left out", async () => {
    const raw = db.collection("nv_accounts");
    await raw.insertOne({ id: 3, title: "c", profile: { city: "Oslo", pin: "1" }, tags: [] });
    try {
      expect(await space.getView(fx.NvCity).findById(3)).toEqual({
        id: 3,
        title: "c",
        profile: { city: "Oslo" },
        extra: null,
      });
    } finally {
      await raw.deleteOne({ id: 3 });
    }
  });

  it("a view field typed as the whole object keeps every field", async () => {
    const [row] = await space.getView(fx.NvWhole).findMany({ filter: {}, controls: byId } as never);
    expect(row).toEqual({
      id: 1,
      profile: FULL.profile,
      settings: FULL.settings,
      tags: FULL.tags,
    });
  });

  it("a sealed field declared inside the object is decrypted", async () => {
    const [row] = await space
      .getView(fx.NvSealed)
      .findMany({ filter: {}, controls: byId } as never);
    expect(row).toEqual({ id: 1, profile: { city: "Paris", pin: "1234", secret: "s3" } });
  });

  it("a group key is the declared part: rows that differ outside it are one group", async () => {
    const raw = db.collection("nv_accounts");
    await raw.insertOne({ id: 4, extra: { kept: "k", hidden: "other" } });
    try {
      const rows = await db
        .collection("nv_grouped")
        .find({}, { sort: { n: 1 } })
        .toArray();
      expect(rows).toEqual([
        { extra: null, n: 1 },
        { extra: { kept: "k" }, n: 2 },
      ]);
    } finally {
      await raw.deleteOne({ id: 4 });
    }
  });
});
