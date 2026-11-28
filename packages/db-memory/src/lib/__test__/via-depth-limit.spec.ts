import type { DbSpace } from "@atscript/db";
import { beforeAll, beforeEach } from "vite-plus/test";

import { defineViaDepthLimitCases } from "../../../../db/test-kit/via-depth-limit-cases";
import { bootstrapStoredTables, createTestSpace, prepareFixtures } from "./test-utils";

// `@db.depth.limit` on `@db.rel.via` nested writes (since 0.1.199). This
// adapter has no rollback: "nothing written" shows the refusal came first.

let fx: Record<string, any>;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/via-depth.as");
});

beforeEach(async () => {
  space = createTestSpace();
  await bootstrapStoredTables(
    space,
    Object.values(fx).filter((v) => typeof v === "function"),
  );
});

defineViaDepthLimitCases(() => ({ fx, space }));
