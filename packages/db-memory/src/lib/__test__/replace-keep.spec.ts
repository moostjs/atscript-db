import { randomBytes } from "node:crypto";
import { DbSpace } from "@atscript/db";
import { beforeAll, beforeEach, describe } from "vite-plus/test";

import { replaceKeepCases, STORED } from "../../../../db/src/__test__/replace-keep-cases";
import { MemoryAdapter } from "../index";
import { bootstrapStoredTables, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
let docs: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/replace-keep.as");
});

beforeEach(async () => {
  const space = new DbSpace(() => new MemoryAdapter(), {
    encryption: { defaultKeyId: "k", keys: { k: randomBytes(32) } },
  });
  await bootstrapStoredTables(space, [fx.RkOwner, fx.RkDoc]);
  await (space.getTable(fx.RkOwner) as any).insertMany([
    { id: 1, name: "o1" },
    { id: 2, name: "o2" },
  ]);
  docs = space.getTable(fx.RkDoc);
  await docs.insertOne(structuredClone(STORED));
});

describe("[memory] replace with `keep`", () => {
  replaceKeepCases(() => docs);
});
