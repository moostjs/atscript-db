import { beforeAll, describe } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { defineAppendOnlyCases } from "../../../../db/test-kit/append-only-cases";
import { createTestSpace, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/append-only.as");
  space = createTestSpace();
  await new SchemaSync(space).run([fx.AoAccount, fx.AoEntry, fx.AoLine, fx.AoTag, fx.AoLink], {
    force: true,
  });
});

describe("[memory] an append-only table", () => {
  defineAppendOnlyCases(() => ({
    accounts: space.getTable(fx.AoAccount),
    entries: space.getTable(fx.AoEntry),
    lines: space.getTable(fx.AoLine),
    tags: space.getTable(fx.AoTag),
    links: space.getTable(fx.AoLink),
  }));
});
