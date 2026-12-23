import { randomBytes } from "node:crypto";
import { DbSpace } from "@atscript/db";
import { beforeAll, beforeEach, describe } from "vite-plus/test";

import { defineJsonAsStoredCases } from "../../../../db/test-kit/json-as-stored-cases";
import { MemoryAdapter } from "../memory-adapter";
import { bootstrapStoredTables, prepareFixtures } from "./test-utils";

describe("[memory] a value stored whole", () => {
  let fx: any;
  let space: DbSpace;

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/json-as-stored.as");
  });

  beforeEach(async () => {
    space = new DbSpace(() => new MemoryAdapter(), {
      encryption: { defaultKeyId: "k1", keys: { k1: randomBytes(32) } },
    });
    await bootstrapStoredTables(space, [fx.JasItem]);
  });

  defineJsonAsStoredCases(
    () => space.getTable(fx.JasItem),
    () => space.getView(fx.JasView),
    { selectsParts: true },
  );
});
