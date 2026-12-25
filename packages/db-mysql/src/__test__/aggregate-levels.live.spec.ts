import { describe, expect, it, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";

import { AL_ROWS, defineAggregateLevelCases } from "../../../db/test-kit/aggregate-levels-cases";
import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import { prepareFixtures } from "./test-utils";
import {
  mysqlReachable,
  mysqlIsMariaDb,
  recreateMysqlDatabase,
  dropMysqlDatabase,
} from "./live-server";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// Server-gated: runs against a live MySQL when one is reachable, skips
// otherwise. The shared case table of countDistinct over a field list,
// conditional aggregates and two-level aggregates (since 0.1.168).

const DB = "agglevels_live";
const reachable = await mysqlReachable();
/** `CONVERT_TZ` of MariaDB 11.4 ends in 2038: no buckets in a zone. */
const mariaDb = reachable && (await mysqlIsMariaDb());

let fx: Record<string, any>;
let driver: Mysql2Driver;
let space: DbSpace;

describe.skipIf(!reachable)("[mysql live] aggregate levels", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/agg-levels.as");
    driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
    space = new DbSpace(() => new MysqlAdapter(driver));
    const result = await syncSchema(space, [fx.AlSale]);
    expect(result.status).toBe("synced");
    await space.getTable(fx.AlSale).insertMany(AL_ROWS as never);
  });

  afterAll(async () => {
    await driver?.close();
    await dropMysqlDatabase(DB);
  });

  defineAggregateLevelCases("MySQL", () => space.getTable(fx.AlSale), { timeZones: !mariaDb });

  it.runIf(mariaDb)("[MariaDB] a bucket in a time zone is refused, with the reason", async () => {
    const day = (tz: string) =>
      space.getTable(fx.AlSale).aggregate({
        filter: {},
        controls: {
          $groupBy: ["d"],
          $select: [{ $bucket: "day", $field: "createdAt", $tz: tz, $as: "d" }],
        },
      } as never);
    await expect(day("Europe/Berlin")).rejects.toMatchObject({
      code: "BUCKET_TZ_UNAVAILABLE",
      message: expect.stringContaining("does not convert instants after 2038"),
    });
    expect((await day("UTC")).length).toBeGreaterThan(1);
  });
});
