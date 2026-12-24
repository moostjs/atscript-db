import { beforeAll, describe, expect, it } from "vite-plus/test";

import { createAdapter } from "../index";
import { prepareFixtures } from "./test-utils";

// A table without a primary key holds any number of rows, equal ones too.

let table: any;

beforeAll(async () => {
  await prepareFixtures();
  const { IoSensor, IoReading } = (await import("./fixtures/insert-only.as")) as any;
  const space = createAdapter();
  await (space.getTable(IoSensor) as any).insertOne({ id: 1, name: "s" });
  table = space.getTable(IoReading);
});

const row = (value: number) => ({ at: 1_767_225_600_000, sensorId: 1, channel: "a", value });
const values = async () =>
  (await table.findMany({ filter: {}, controls: { $sort: { value: 1 } } })).map(
    (r: any) => r.value,
  );

describe("a table without a primary key", () => {
  it("keeps every row, changes the matching ones and deletes them", async () => {
    await table.insertMany([row(1), row(1), row(2)]);
    await table.insertOne(row(3));
    expect(await values()).toEqual([1, 1, 2, 3]);
    expect(await table.updateMany({ value: 1 }, { value: 5 })).toMatchObject({ matchedCount: 2 });
    expect(await values()).toEqual([2, 3, 5, 5]);
    expect(await table.deleteMany({ value: { $gte: 5 } })).toEqual({ deletedCount: 2 });
    await table.insertOne(row(4));
    expect(await values()).toEqual([2, 3, 4]);
  });
});
