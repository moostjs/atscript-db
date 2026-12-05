import { DbSpace } from "@atscript/db";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { buildMongoFilter } from "../mongo-filter";
import { prepareFixtures } from "./test-utils";

// WHY: a CAS write adds the expected version to the filter it builds. With an
// empty filter that object used to be `buildMongoFilter`'s SHARED empty
// filter: every later unfiltered read and write of the process then filtered
// by that version. `buildMongoFilter` now returns a fresh object every call.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/version-occ.as");
});

function setup() {
  const filters: unknown[] = [];
  const collection = {
    updateOne: async (filter: unknown) => {
      filters.push(filter);
      return { matchedCount: 0, modifiedCount: 0 };
    },
    find: (filter: unknown) => {
      filters.push(filter);
      return { toArray: async () => [] };
    },
  };
  const db = { databaseName: "fake", collection: () => collection } as never;
  const space = new DbSpace(() => new MongoAdapter(db));
  space.getTable(fx.VersionedUserTable).getMetadata();
  const adapter = space.getAdapter(fx.VersionedUserTable) as unknown as MongoAdapter;
  return { adapter, filters };
}

describe("CAS write filters", () => {
  it("a CAS write with an empty filter leaves later unfiltered statements unfiltered", async () => {
    const { adapter, filters } = setup();
    await adapter.updateOne({}, { name: "x" }, undefined, 3);
    await adapter.updateOne({}, { name: "y" });
    await adapter.findMany({ filter: {}, controls: {} });
    expect(filters).toEqual([{ version: 3 }, {}, {}]);
    expect(buildMongoFilter({})).toEqual({});
    // no caller ever shares the object another one got
    expect(buildMongoFilter({})).not.toBe(buildMongoFilter({}));
    expect(buildMongoFilter({ $and: [] })).not.toBe(buildMongoFilter({ $and: [] }));
  });

  it("a CAS write with a key filter adds the version to its own filter", async () => {
    const { adapter, filters } = setup();
    await adapter.updateOne({ id: 1 }, { name: "x" }, undefined, 3);
    await adapter.updateOne({ id: 1 }, { name: "y" });
    expect(filters).toEqual([{ id: 1, version: 3 }, { id: 1 }]);
  });
});
