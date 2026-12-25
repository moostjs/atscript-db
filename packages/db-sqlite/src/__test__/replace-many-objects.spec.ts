import { expect, it } from "vite-plus/test";

import { createAdapter } from "../index";
import { prepareFixtures } from "./test-utils";

// WHY: `replaceMany` sets what the record carries on every matching row; the columns of an object it
// leaves out were set to NULL, unlike every other field.
it("replaceMany keeps an object the record leaves out, and replaces one it carries", async () => {
  await prepareFixtures();
  const { RmItem } = (await import("./fixtures/replace-many-objects.as")) as any;
  const items = createAdapter(":memory:").getTable(RmItem) as any;
  await items.ensureTable();
  const address = { city: "Rome", geo: { lat: 1 } };
  await items.insertOne({ id: 1, views: 1, note: "n", address });

  await items.replaceMany({ id: 1 }, { views: 2 });
  const read = () => items.findOne({ filter: { id: 1 }, controls: {} });
  expect(await read()).toEqual({ id: 1, views: 2, note: "n", address });

  await items.replaceMany({ id: 1 }, { views: 3, address: { city: "Bern" } });
  expect(await read()).toMatchObject({ views: 3, address: { city: "Bern", geo: null } });
});

it("replaceMany of an empty record writes nothing and answers the rows it matches", async () => {
  await prepareFixtures();
  const { RmLoose, RmStamped } = (await import("./fixtures/replace-many-objects.as")) as any;
  const space = createAdapter(":memory:");
  for (const model of [RmLoose, RmStamped]) {
    const table = space.getTable(model) as any;
    await table.ensureTable();
    await table.insertMany([{ id: 1, note: "a" }, { id: 2 }]);
    const rows = await table.findMany({});
    for (const empty of [{}, { note: undefined }]) {
      const result = await table.replaceMany({ id: { $lt: 3 } }, empty);
      expect(result).toEqual({ matchedCount: 2, modifiedCount: 0 });
    }
    expect(await table.findMany({})).toEqual(rows);
  }
});
