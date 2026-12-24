import { beforeAll, describe } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import {
  defineInsertOnlyRefusals,
  defineSeriesTimeCases,
  markTimeSeries,
} from "../../../db/test-kit/insert-only-cases";
import { MysqlAdapter } from "../mysql-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

// A `@db.mongo.timeseries` table is an ordinary, insert-only table on MySQL: a
// refused call sends no write.

let fx: Record<string, any>;
const driver = createMockDriver();
const space = new DbSpace(() => new MysqlAdapter(driver));

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/insert-only.as");
  markTimeSeries(fx.IoReading, "at", "sensorId");
});

describe("[mysql] an insert-only table", () => {
  defineInsertOnlyRefusals(
    () => ({
      sites: space.getTable(fx.IoSite),
      sensors: space.getTable(fx.IoSensor),
      readings: space.getTable(fx.IoReading),
    }),
    async () =>
      driver.calls.filter((c) => /^\s*(insert|update|delete|replace)/i.test(c.sql)).length,
  );
  defineSeriesTimeCases(() => space.getTable(fx.IoReading));
});
