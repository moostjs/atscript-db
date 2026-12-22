import { DbSpace, type AtscriptDbTable } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// A foreign key inside a plain nested object is checked and cascaded like a
// top-level one — the same rows as the other adapter's `nested-fk.spec`.

let fx: Record<string, any>;
let cities: AtscriptDbTable<any>;
let shops: AtscriptDbTable<any>;
let offices: AtscriptDbTable<any>;
let depots: AtscriptDbTable<any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/nested-fk.as");
});

beforeEach(async () => {
  const driver = new BetterSqlite3Driver(":memory:");
  const space = new DbSpace(() => new SqliteAdapter(driver));
  const types = [fx.NfCity, fx.NfShop, fx.NfOffice, fx.NfDepot];
  expect((await syncSchema(space, types, { silent: true } as never))?.status).toBe("synced");
  [cities, shops, offices, depots] = types.map(
    (type) => space.getTable(type) as AtscriptDbTable<any>,
  ) as [any, any, any, any];
  await cities.insertMany([1, 2, 3, 4].map((id) => ({ id })));
});

const violation = { code: "FK_VIOLATION" };
const row = (table: AtscriptDbTable<any>, id: number) => table.findById(id as never);

describe("[sqlite] a foreign key inside a nested object", () => {
  it("must name an existing row, on every write", async () => {
    await expect(shops.insertOne({ id: 1, address: { cityId: 99 } })).rejects.toMatchObject(
      violation,
    );
    const deep = { id: 1, address: { geo: { regionId: 99 } } };
    await expect(shops.insertOne(deep)).rejects.toMatchObject(violation);
    await shops.insertMany([{ id: 1, address: { cityId: 1 } }, { id: 2 }]);
    await expect(shops.replaceOne({ id: 1, address: { cityId: 99 } })).rejects.toMatchObject(
      violation,
    );
    await expect(shops.updateOne({ id: 1, address: { cityId: 99 } })).rejects.toMatchObject(
      violation,
    );
    await expect(shops.updateMany({}, { address: { cityId: 99 } })).rejects.toMatchObject(
      violation,
    );
    expect(
      await shops.validateRows([{ id: 3, address: { cityId: 99 } }], "insert", { fk: true }),
    ).toMatchObject([{ index: 0, path: "address.cityId" }]);
    expect(await row(shops, 1)).toMatchObject({ address: { cityId: 1 } });
  });

  it("a required one is required when its object is given", async () => {
    const missing = { errors: [{ path: "site.cityId" }] };
    const bad = { id: 1, site: { zip: "z" } };
    await expect(offices.insertOne(bad)).rejects.toMatchObject(missing);
    await expect(offices.replaceOne(bad)).rejects.toMatchObject(missing);
    await expect(depots.insertOne(bad)).rejects.toMatchObject(missing);
    await offices.insertOne({ id: 1 });
    // a merge-strategy patch keeps the stored one
    await depots.insertOne({ id: 1, site: { zip: "a", cityId: 2 } });
    await depots.updateOne({ id: 1, site: { zip: "b" } });
    expect(await row(depots, 1)).toMatchObject({ site: { zip: "b", cityId: 2 } });
  });

  it("setNull / setDefault write that field only; other rows stay", async () => {
    await shops.insertMany([
      { id: 1, address: { zip: "a", cityId: 2, geo: { note: "n", regionId: 3 } } },
      { id: 2, address: null },
      { id: 3, address: { zip: "c", cityId: 4 } },
      { id: 4 },
    ]);
    const others = await shops.findMany({
      filter: { id: { $gt: 1 } },
      controls: { $sort: { id: 1 } },
    } as never);
    await cities.deleteOne(2 as never);
    expect(await row(shops, 1)).toMatchObject({
      address: { zip: "a", cityId: null, geo: { note: "n", regionId: 3 } },
    });
    await cities.deleteMany({ id: 3 } as never);
    expect(await row(shops, 1)).toMatchObject({
      address: { zip: "a", cityId: null, geo: { note: "n", regionId: 1 } },
    });
    expect(
      await shops.findMany({ filter: { id: { $gt: 1 } }, controls: { $sort: { id: 1 } } } as never),
    ).toEqual(others);
  });

  it("cascade deletes the rows, restrict refuses", async () => {
    await offices.insertMany([
      { id: 1, site: { cityId: 2 } },
      { id: 2, site: { cityId: 3 } },
      { id: 3, site: null },
    ]);
    await depots.insertOne({ id: 1, site: { cityId: 4 } });
    await cities.deleteOne(2 as never);
    expect(
      await offices.findMany({ controls: { $select: ["id"], $sort: { id: 1 } } } as never),
    ).toEqual([{ id: 2 }, { id: 3 }]);
    await expect(cities.deleteOne(4 as never)).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
