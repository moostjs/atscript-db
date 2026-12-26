import type { DbSpace } from "@atscript/db";
import { beforeAll, beforeEach, describe } from "vite-plus/test";

import { ownerCases, ownerTables, seedOwners } from "../../../../db/test-kit/owner-cases";
import { ownerProperty } from "../../../../db/test-kit/owner-property";
import { bootstrapStoredTables, createTestSpace, prepareFixtures } from "./test-utils";

let space: DbSpace;
let fx: Record<string, any>;

describe("[memory] the owner of a row", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/owned.as");
  });
  beforeEach(async () => {
    space = createTestSpace();
    await bootstrapStoredTables(space, ownerTables(fx));
    await seedOwners({ space, fx });
  });

  ownerCases(() => ({ space, fx }), { views: false });
  ownerProperty(() => ({ space, fx }), 40);
});
