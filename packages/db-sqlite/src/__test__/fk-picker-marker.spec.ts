import { DbSpace, serializeMetaType, type AtscriptDbTable } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";
import { beforeAll, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// A type with an `@db.rel.FK` kept in an array or a `@db.json` field — the same
// rows as the other adapter's `fk-picker-marker.spec`.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/fk-picker-marker.as");
});

it("[sqlite] is no constraint: the table syncs, dangling keys are stored, deletes leave the rows", async () => {
  const driver = new BetterSqlite3Driver(":memory:");
  const space = new DbSpace(() => new SqliteAdapter(driver));
  const result = await syncSchema(space, [fx.PmCity, fx.PmOrder]);
  expect(result.status).toBe("synced");
  const orders = space.getTable(fx.PmOrder) as AtscriptDbTable<any>;
  const cities = space.getTable(fx.PmCity) as AtscriptDbTable<any>;
  expect([...orders.foreignKeys.values()].map((fk) => fk.fields)).toEqual([["main.cityId"]]);

  await cities.insertMany([{ id: 1 }, { id: 2 }]);
  const row = {
    id: 1,
    lines: [{ cityId: 1 }, { cityId: 99 }],
    more: { lines: [{ cityId: 1 }] },
    first: { cityId: 1 },
    stops: [{ cityId: 1 }],
  };
  await orders.insertMany([row, { id: 2, main: { cityId: 1 } }, { id: 3, main: { cityId: 2 } }]);
  await expect(orders.insertOne({ id: 4, main: { cityId: 99 } })).rejects.toMatchObject({
    code: "FK_VIOLATION",
  });
  expect(await cities.deleteOne(1 as never)).toEqual({ deletedCount: 1 });
  const left = await orders.findMany({ controls: { $sort: { id: 1 } } } as never);
  expect(left.map((r: any) => r.id)).toEqual([1, 3]);
  expect(left[0]).toMatchObject(row);
});

it("[sqlite] /meta still serves its reference and marker for the picker", () => {
  const props = (serializeMetaType(fx.PmOrder) as any).type.props;
  for (const item of [props.lines.type.of, props.stops.type.of]) {
    const city = item.type.props.cityId;
    expect(city.metadata["db.rel.FK"]).toBe(true);
    expect(city.ref).toMatchObject({ field: "id", type: { id: "PmCity" } });
  }
  // a type served once is referred to after that
  expect(props.first.type).toMatchObject({ kind: "$ref", id: "PmLine" });
});
