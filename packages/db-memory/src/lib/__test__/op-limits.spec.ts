import { beforeAll, beforeEach, describe } from "vite-plus/test";

import { defineOpLimitsCases } from "../../../../db/test-kit/op-limits-cases";
import { bootstrapStoredTables, createTestSpace, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
let table: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/op-limits.as");
});

beforeEach(async () => {
  const space = createTestSpace();
  await bootstrapStoredTables(space, [fx.OlCounter]);
  table = space.getTable(fx.OlCounter);
});

describe("MemoryAdapter — field operators on fields with limits", () => {
  defineOpLimitsCases({ table: () => table, rollsBack: false });
});
