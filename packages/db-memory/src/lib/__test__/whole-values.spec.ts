import { beforeAll, describe, expect, it } from "vite-plus/test";

import { createTestSpace, prepareFixtures } from "./test-utils";

// A value stored whole (a tuple, a geo point, a `@db.json` object) is compared by its content,
// as MongoDB compares it; a nested object is compared by its fields only, as on SQL.

let places: any;

beforeAll(async () => {
  await prepareFixtures();
  const { WvPlace } = await import("./fixtures/whole-values.as");
  places = createTestSpace().getTable(WvPlace);
  await places.insertMany([
    {
      id: 1,
      geo: [10, 50],
      pair: ["a", 1],
      prefs: { theme: "x", size: 2 },
      contact: { city: "a" },
    },
    { id: 2, geo: [10, 51], pair: ["a", 2], prefs: { theme: "x" }, contact: { city: "b" } },
    { id: 3 },
  ]);
});

const ids = async (filter: object) =>
  (await places.findMany({ filter, controls: { $sort: { id: 1 } } })).map((r: any) => r.id);

describe("[memory] values compared whole", () => {
  it.each([
    ["geo", [10, 50], [10, 0]],
    ["pair", ["a", 1], ["a"]],
    ["prefs", { size: 2, theme: "x" }, { theme: "x", size: 3 }],
  ])("%s: $eq, $ne, $in and $nin by content", async (field, equal, other) => {
    expect(await ids({ [field]: { $eq: equal } })).toEqual([1]);
    expect(await ids({ [field]: { $eq: other } })).toEqual([]);
    expect(await ids({ [field]: { $ne: equal } })).toEqual([2, 3]);
    expect(await ids({ [field]: { $in: [other, equal] } })).toEqual([1]);
    expect(await ids({ [field]: { $nin: [equal] } })).toEqual([2, 3]);
  });

  it("a nested object is no sort key and no comparand", async () => {
    const refused = { code: "INVALID_QUERY", errors: [{ code: "FIELD_NESTED_OBJECT" }] };
    await expect(places.findMany({ controls: { $sort: { contact: 1 } } })).rejects.toMatchObject(
      refused,
    );
    await expect(places.findMany({ filter: { contact: "x" } })).rejects.toMatchObject(refused);
    await expect(
      places.findMany({ filter: { contact: { $eq: { city: "a" } } } }),
    ).rejects.toMatchObject(refused);
    expect(await ids({ contact: null })).toEqual([3]);
    expect(await ids({ contact: { $exists: true } })).toEqual([1, 2]);
  });
});
