import { beforeAll, describe } from "vite-plus/test";

import {
  defineExclusionCases,
  defineListInclusionCases,
  PX_ROWS,
} from "../../../../db/test-kit/exclusion-cases";
import { createAdapter } from "../index";
import { prepareFixtures } from "./test-utils";

let table: any;

beforeAll(async () => {
  await prepareFixtures();
  const { PxOrder } = (await import("./fixtures/exclusions.as")) as any;
  table = createAdapter().getTable(PxOrder);
  await table.insertMany(PX_ROWS);
});

describe("[memory] an exclusion $select", () => defineExclusionCases(() => table));

describe("[memory] an inclusion $select", () => defineListInclusionCases(() => table));
