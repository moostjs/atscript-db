import { beforeAll, describe, expect, it } from "vite-plus/test";
import { DbSpace, type TResolvedBucket } from "@atscript/db";

import { MysqlAdapter } from "../mysql-adapter";
import { mysqlCalendarBucket, mysqlTemporalFsp } from "../sql-builder";
import { createMockDriver, prepareFixtures } from "./test-utils";

/**
 * A view column over a native TIMESTAMP / DATETIME column — read as is, or as
 * the `min` / `max` over it — has that column's storage (`viewSourceField`):
 * filters bind the UTC datetime text at the source's precision, calendar
 * buckets use the TIMESTAMP form, exactly as on the table.
 */

let fx: Record<string, any>;
beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-timestamps.as");
});

const MS = Date.UTC(2024, 11, 12, 10, 40, 0, 123);

function setup() {
  const driver = createMockDriver({ allResult: [] });
  const space = new DbSpace(() => new MysqlAdapter(driver));
  return { driver, space };
}

/** The params of the one read `run` sends. */
async function readParams(run: (space: DbSpace) => Promise<unknown>) {
  const { driver, space } = setup();
  await run(space);
  const reads = driver.calls.filter((c) => c.method === "all");
  expect(reads).toHaveLength(1);
  return reads[0]!.params;
}

describe("[mysql] view columns over native TIMESTAMP / DATETIME columns", () => {
  it("resolve the source column's precision — the view field's own @db.mysql.type is not consulted", () => {
    const { space } = setup();
    const fd = (type: any, path: string) =>
      space.getView(type).fieldDescriptors.find((f) => f.path === path)!;
    expect(mysqlTemporalFsp(fd(fx.VtIssueRow, "openedAt"))).toBe(0);
    expect(mysqlTemporalFsp(fd(fx.VtIssueRow, "closedAt"))).toBe(3);
    expect(mysqlTemporalFsp(fd(fx.VtIssueRow, "dueAt"))).toBe(0);
    expect(mysqlTemporalFsp(fd(fx.VtIssueRow, "createdAt"))).toBe(0);
    expect(mysqlTemporalFsp(fd(fx.VtIssueStats, "lastClosedAt"))).toBe(3);
    expect(mysqlTemporalFsp(fd(fx.VtIssueStats, "total"))).toBeUndefined();
  });

  it("a filter binds the UTC datetime text, as on the table", async () => {
    const filter = {
      openedAt: { $gte: MS },
      closedAt: { $lt: MS },
      dueAt: MS,
      createdAt: { $gte: MS },
    };
    const onTable = await readParams((space) =>
      space.getTable(fx.VtIssue).findMany({ filter, controls: {} }),
    );
    const onView = await readParams((space) =>
      space.getView(fx.VtIssueRow).findMany({ filter, controls: {} }),
    );
    expect(onTable).toEqual([
      "2024-12-12 10:40:00",
      "2024-12-12 10:40:00.123",
      "2024-12-12 10:40:00",
      "2024-12-12 10:40:00",
    ]);
    expect(onView).toEqual(onTable);
  });

  it("a filter on a max over a TIMESTAMP(3) column binds the datetime text", async () => {
    const params = await readParams((space) =>
      space
        .getView(fx.VtIssueStats)
        .findMany({ filter: { lastClosedAt: { $gte: MS } }, controls: {} }),
    );
    expect(params).toEqual(["2024-12-12 10:40:00.123"]);
  });

  it.each(["closedAt", "dueAt"])(
    "a calendar bucket over the view's %s renders the table's native-temporal form",
    async (field) => {
      const { driver, space } = setup();
      const table = space.getTable(fx.VtIssue);
      const bucket: TResolvedBucket = {
        alias: "day",
        field,
        unit: "day",
        tz: "UTC",
        weekStart: "mon",
        weekStartIso: 1,
        fd: table.fieldDescriptors.find((f) => f.path === field)!,
      };
      await space.getView(fx.VtIssueRow).aggregate({
        filter: {},
        controls: {
          $select: [
            { $bucket: "day", $field: field, $tz: "UTC", $as: "day" },
            { $fn: "count", $field: "*", $as: "n" },
          ],
          $groupBy: ["day"],
        } as never,
      });
      const sql = driver.calls.find((c) => c.method === "all")!.sql;
      expect(sql).toContain(`${mysqlCalendarBucket(`\`${field}\``, bucket)} AS \`day\``);
      expect(sql).toContain(`CAST(\`${field}\` AS DATETIME)`);
    },
  );
});
