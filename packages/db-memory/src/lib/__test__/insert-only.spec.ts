import { beforeAll, describe } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import {
  defineInsertOnlyCases,
  defineSeriesTimeCases,
  markTimeSeries,
} from "../../../../db/test-kit/insert-only-cases";
import { createTestSpace, prepareFixtures } from "./test-utils";

// A `@db.mongo.timeseries` table is insert-only on the in-memory adapter too.

let fx: Record<string, any>;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/insert-only.as");
  markTimeSeries(fx.IoReading, "at", "sensorId");
  space = createTestSpace();
  await new SchemaSync(space).run([fx.IoSite, fx.IoSensor, fx.IoReading], { force: true });
});

describe("[memory] an insert-only table", () => {
  defineInsertOnlyCases(() => ({
    sites: space.getTable(fx.IoSite),
    sensors: space.getTable(fx.IoSensor),
    readings: space.getTable(fx.IoReading),
  }));
  defineSeriesTimeCases(() => space.getTable(fx.IoReading));
});
