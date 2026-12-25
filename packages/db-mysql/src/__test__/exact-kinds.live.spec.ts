import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";

import { MAX, defineExactKindCases } from "../../../db-sql-tools/test-kit/exact-kinds-cases";
import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import { MysqlExactNumber } from "../sql-builder";
import { prepareFixtures } from "./test-utils";
import {
  mysqlColumnType,
  mysqlReachable,
  mysqlIsMariaDb,
  recreateMysqlDatabase,
  dropMysqlDatabase,
} from "./live-server";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// Server-gated: runs against a live MySQL when one is reachable, skips
// otherwise. `long` (BIGINT, bound as a bigint) and exact `decimal` (DECIMAL,
// read as mysql2's text, bound as an exact literal) — the shared case table,
// plus MySQL's own reads and comparisons (since 0.1.209).

const DB = "exactkinds_live";
const RETYPE_DB = "exactkinds_retype_live";
const reachable = await mysqlReachable();
const mariaDb = reachable && (await mysqlIsMariaDb());

let fx: Record<string, any>;
let driver: Mysql2Driver;
let space: DbSpace;

describe.skipIf(!reachable)("[mysql live] long / exact decimal", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/exact-kinds.as");
    driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
    space = new DbSpace(() => new MysqlAdapter(driver));
    const result = await syncSchema(space, [
      fx.XkAccount,
      fx.XkEntry,
      fx.XkGroupTotals,
      fx.XkEntryList,
      fx.XkPlain,
    ]);
    expect(result.status).toBe("synced");
  });

  afterAll(async () => {
    await driver?.close();
    await dropMysqlDatabase(DB);
  });

  defineExactKindCases(
    "MySQL",
    () => ({
      accounts: space.getTable(fx.XkAccount) as never,
      entries: space.getTable(fx.XkEntry) as never,
      totals: space.getView(fx.XkGroupTotals) as never,
      entryList: space.getView(fx.XkEntryList) as never,
    }),
    { exactDecimal: true, generatedFollowsMax: true },
  );

  // Why: the driver hands DECIMAL over as its text, BIGINT as a number within 2^53 and text beyond.
  it("the driver reads DECIMAL as its text and BIGINT exactly", async () => {
    const rows = await driver.all(
      `SELECT CAST('12345678901234567.89' AS DECIMAL(30,2)) AS d, CAST(12.5 AS DECIMAL(10,2)) AS p,
              CAST(9223372036854775807 AS SIGNED) AS l, CAST(5 AS SIGNED) AS s, COUNT(*) AS n`,
    );
    expect(rows).toEqual([{ d: "12345678901234567.89", p: "12.50", l: MAX, s: 5, n: 1 }]);
  });

  // Why: MySQL compares a quoted string with a DECIMAL / BIGINT as a DOUBLE — the reason
  // comparands are bound as exact literals and bigints.
  it("an exact literal / bigint compares by value where quoted text does not", async () => {
    const quoted = await driver.all<{ n: number }>(
      "SELECT (CAST('12345678901234567.89' AS DECIMAL(30,2)) = ?) + 0 AS n",
      ["12345678901234567.88"],
    );
    const exact = await driver.all<{ n: number }>(
      "SELECT (CAST('12345678901234567.89' AS DECIMAL(30,2)) = ?) + 0 AS n",
      [MysqlExactNumber.of("12345678901234567.88")],
    );
    const big = await driver.all<{ n: number }>(
      "SELECT (CAST(9007199254740993 AS SIGNED) = ?) + 0 AS n",
      [9007199254740992n],
    );
    expect([quoted[0]!.n, exact[0]!.n, big[0]!.n]).toEqual([1, 0, 0]);
  });

  // Why: a `number` stored as DECIMAL (and a SUM / AVG of integers) must still read as a JS number.
  it("a number column stored as DECIMAL reads a number", async () => {
    const plain = space.getTable(fx.XkPlain);
    await plain.insertOne({ id: 1, score: 1.5, fixed: 2.25 } as never);
    expect(await plain.findMany({} as never)).toEqual([{ id: 1, score: 1.5, fixed: 2.25 }]);
    const [agg] = await plain.aggregate({
      controls: {
        $select: [
          { $fn: "sum", $field: "fixed", $as: "s" },
          { $fn: "avg", $field: "id", $as: "a" },
        ],
      },
    } as never);
    expect(agg).toEqual({ s: 2.25, a: 1 });
  });

  // Why: number.int.int64 and long are both BIGINT (no change); a decimal's precision is a type.
  it("number.int.int64 → long keeps BIGINT; a decimal precision change retypes DECIMAL", async () => {
    // its own database: a sync of one table drops the tables an earlier sync created
    const own = new Mysql2Driver(await recreateMysqlDatabase(RETYPE_DB));
    try {
      const v1 = new DbSpace(() => new MysqlAdapter(own));
      expect((await syncSchema(v1, [fx.XkRetypeV1])).status).toBe("synced");
      await v1
        .getTable(fx.XkRetypeV1)
        .insertOne({ id: 1, v: 9007199254740991, d: "1.50" } as never);
      const v2 = new DbSpace(() => new MysqlAdapter(own));
      expect((await syncSchema(v2, [fx.XkRetypeV2])).status).toBe("synced");
      const columns = await own.all<{ name: string; type: string }>(
        `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'xk_retype' ORDER BY ORDINAL_POSITION`,
      );
      expect(columns.map((c) => [c.name, mysqlColumnType(c.type.toLowerCase(), mariaDb)])).toEqual([
        ["id", "double"],
        ["v", "bigint"],
        ["d", "decimal(30,4)"],
      ]);
      expect(await v2.getTable(fx.XkRetypeV2).findMany({} as never)).toEqual([
        { id: 1, v: "9007199254740991", d: "1.5000" },
      ]);
    } finally {
      await own.close();
      await dropMysqlDatabase(RETYPE_DB);
    }
  });
});
