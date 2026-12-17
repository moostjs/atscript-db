import type { DbSpace } from "@atscript/db";
import { beforeAll } from "vite-plus/test";

import { AF_ROWS, defineArrayFilterCases } from "../../../../db/test-kit/array-filter-cases";
import { createTestSpace, prepareFixtures } from "./test-utils";

// Array fields on the in-memory adapter: element tests, `$size`, numeric
// comparands of a number array and the core's refusals — the shared case
// table MongoDB runs too.

let fx: Record<string, any>;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/array-filters.as");
  space = createTestSpace();
  await space.getTable(fx.AfRow).insertMany(AF_ROWS as never);
});

defineArrayFilterCases("memory", () => space.getTable(fx.AfRow) as never);
