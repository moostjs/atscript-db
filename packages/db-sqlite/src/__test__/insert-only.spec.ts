import { beforeAll, describe } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import {
  defineInsertOnlyCases,
  defineSeriesTimeCases,
  markTimeSeries,
} from "../../../db/test-kit/insert-only-cases";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

// A `@db.mongo.timeseries` table is an ordinary, insert-only table on SQLite.

let fx: Record<string, any>;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/insert-only.as");
  markTimeSeries(fx.IoReading, "at", "sensorId");
  const driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver));
  await new SchemaSync(space).run([fx.IoSite, fx.IoSensor, fx.IoReading], { force: true });
});

describe("[sqlite] an insert-only table", () => {
  defineInsertOnlyCases(() => ({
    sites: space.getTable(fx.IoSite),
    sensors: space.getTable(fx.IoSensor),
    readings: space.getTable(fx.IoReading),
  }));
  defineSeriesTimeCases(() => space.getTable(fx.IoReading));
});
