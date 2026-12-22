import { randomBytes } from "node:crypto";

import { DbSpace } from "@atscript/db";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { MemoryAdapter } from "../memory-adapter";
import { prepareFixtures } from "./test-utils";

// A projection view over part of a nested object: the undeclared fields of
// that object — a `@db.writeOnly` one included — never reach its rows.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/narrowed-view.as");
});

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

let space: DbSpace;

beforeEach(async () => {
  space = new DbSpace(() => new MemoryAdapter(), {
    encryption: { defaultKeyId: "k1", keys: { k1: randomBytes(32) } },
  });
  await space.getTable(fx.NvAccount).insertMany([FULL, BARE]);
});

const byId = { $sort: { id: 1 } } as const;

describe("memory — a view over part of a nested object", () => {
  it("returns the declared fields only; a null object stays null", async () => {
    const view = space.getView(fx.NvCity);
    expect(await view.findMany({ filter: {}, controls: byId })).toEqual([CITY_1, CITY_2]);
    expect(await view.findOne({ filter: { id: 1 }, controls: {} })).toEqual(CITY_1);
    expect(await view.findById(1)).toEqual(CITY_1);
    expect(await view.findManyWithCount({ filter: {}, controls: byId })).toEqual({
      data: [CITY_1, CITY_2],
      count: 2,
    });
  });

  it("$select of the object, of a field inside it, and an exclusion stay inside the view", async () => {
    const view = space.getView(fx.NvCity);
    const read = ($select: unknown) =>
      view.findMany({ filter: {}, controls: { ...byId, $select } as never });
    expect(await read(["profile"])).toEqual([
      { profile: CITY_1.profile },
      { profile: CITY_2.profile },
    ]);
    expect(await read({ extra: 1 })).toEqual([{ extra: { kept: "k" } }, { extra: null }]);
    expect(await read(["profile.address"])).toEqual([
      { profile: { address: { zip: "75001" } } },
      { profile: { address: null } },
    ]);
    expect((await read({ title: 0 }))[0]).toEqual({
      id: 1,
      profile: CITY_1.profile,
      extra: { kept: "k" },
    });
    expect((await read({ "profile.city": 0 }))[0]).toEqual({
      id: 1,
      title: "a",
      profile: { address: { zip: "75001" } },
      extra: { kept: "k" },
    });
  });

  it("refuses the undeclared fields and never groups by them", async () => {
    const view = space.getView(fx.NvCity);
    await expect(
      view.findMany({ filter: { "profile.pin": "1234" }, controls: {} } as never),
    ).rejects.toThrow(/Unknown field "profile.pin"/);
    await expect(
      view.findMany({ filter: {}, controls: { $select: ["profile.pin"] } } as never),
    ).rejects.toThrow(/profile.pin/);
  });

  it("leaves the table's own reads whole", async () => {
    await space.getView(fx.NvCity).findMany({ filter: {}, controls: {} });
    expect(await space.getTable(fx.NvAccount).findById(1)).toMatchObject({
      profile: FULL.profile,
      extra: FULL.extra,
    });
  });

  it("a view field typed as the whole object keeps every field", async () => {
    const [row] = await space.getView(fx.NvWhole).findMany({ filter: {}, controls: byId });
    expect(row).toEqual({
      id: 1,
      profile: FULL.profile,
      settings: FULL.settings,
      tags: FULL.tags,
    });
  });

  it("a sealed field declared inside the object keeps its seal: decrypted, write-only", async () => {
    const view = space.getView(fx.NvSealed);
    const [row] = await view.findMany({ filter: {}, controls: byId });
    expect(row).toEqual({ id: 1, profile: { city: "Paris", pin: "1234", secret: "s3" } });
    const metaOf = (path: string) => view.fieldDescriptors.find((fd) => fd.path === path)!;
    expect(metaOf("profile.pin").type.metadata.has("db.writeOnly")).toBe(true);
    expect(metaOf("profile.secret").encrypted).toBe(true);
    expect(metaOf("profile.city").type.metadata.has("db.writeOnly")).toBe(false);
    await expect(
      view.findMany({ filter: { "profile.secret": "s3" }, controls: {} } as never),
    ).rejects.toThrow();
  });
});

describe("memory — aggregates over a nested object", () => {
  it("refuses the object as a key and as an operand, on the view and on the table", async () => {
    const queries = [
      { $groupBy: ["profile"], $select: ["profile", { $fn: "count", $field: "*", $as: "n" }] },
      { $groupBy: ["id"], $select: ["id", { $fn: "max", $field: "profile", $as: "p" }] },
      {
        $groupBy: ["title"],
        $rowOrder: { id: 1 },
        $select: ["title", { $fn: "first", $field: "profile", $as: "p" }],
      },
    ];
    for (const readable of [space.getView(fx.NvCity), space.getTable(fx.NvAccount)]) {
      for (const controls of queries) {
        await expect(readable.aggregate({ filter: {}, controls } as never)).rejects.toThrow(
          /"profile" — nested object; use one of its leaf fields/,
        );
      }
      expect(
        await readable.aggregate({
          filter: {},
          controls: { $groupBy: ["profile.city"], $sort: { "profile.city": 1 } },
        } as never),
      ).toHaveLength(2);
    }
  });
});
