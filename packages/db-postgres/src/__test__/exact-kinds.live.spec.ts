import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { syncSchema } from "@atscript/db/sync";

import { MAX, defineExactKindCases } from "../../../db-sql-tools/test-kit/exact-kinds-cases";
import { PostgresAdapter } from "../postgres-adapter";
import { PgDriver } from "../pg-driver";
import { prepareFixtures } from "./test-utils";
import { pgReachable, recreatePgDatabase, dropPgDatabase } from "./live-server";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// Server-gated: runs against a live PostgreSQL when one is reachable, skips
// otherwise. `long` (BIGINT) and exact `decimal` (NUMERIC, read as its text)
// — the shared case table, plus PostgreSQL's own reads (since 0.1.209).

const DB = "exactkinds_live";
const RETYPE_DB = "exactkinds_retype_live";
const reachable = await pgReachable();

let fx: Record<string, any>;
let driver: PgDriver;
let space: DbSpace;

describe.skipIf(!reachable)("[postgres live] long / exact decimal", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/exact-kinds.as");
    driver = new PgDriver({ connectionString: await recreatePgDatabase(DB) });
    space = new DbSpace(() => new PostgresAdapter(driver));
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
    await dropPgDatabase(DB);
  });

  defineExactKindCases(
    "PostgreSQL",
    () => ({
      accounts: space.getTable(fx.XkAccount) as never,
      entries: space.getTable(fx.XkEntry) as never,
      totals: space.getView(fx.XkGroupTotals) as never,
      entryList: space.getView(fx.XkEntryList) as never,
    }),
    { exactDecimal: true, generatedFollowsMax: false },
  );

  // Why: the driver hands NUMERIC over as its text, INT8 as a number within 2^53 and text beyond.
  it("the driver reads NUMERIC as its text and BIGINT exactly", async () => {
    const rows = await driver.all(
      `SELECT 12345678901234567.89::numeric AS d, 12.50::numeric(10,2) AS p,
              9223372036854775807::bigint AS l, 5::bigint AS s, count(*) AS n`,
    );
    expect(rows).toEqual([{ d: "12345678901234567.89", p: "12.50", l: MAX, s: 5, n: 1 }]);
  });

  // Why: a `number` stored as NUMERIC must still read as a JS number.
  it("a number column stored as NUMERIC reads a number", async () => {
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
  it("number.int.int64 → long keeps BIGINT; a decimal precision change retypes NUMERIC", async () => {
    // its own database: a sync of one table drops the tables an earlier sync created
    const own = new PgDriver({ connectionString: await recreatePgDatabase(RETYPE_DB) });
    try {
      const v1 = new DbSpace(() => new PostgresAdapter(own));
      expect((await syncSchema(v1, [fx.XkRetypeV1])).status).toBe("synced");
      await v1
        .getTable(fx.XkRetypeV1)
        .insertOne({ id: 1, v: 9007199254740991, d: "1.50" } as never);
      const v2 = new DbSpace(() => new PostgresAdapter(own));
      expect((await syncSchema(v2, [fx.XkRetypeV2])).status).toBe("synced");
      const columns = await own.all<{ column_name: string; type: string }>(
        `SELECT a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS type
           FROM pg_attribute a
          WHERE a.attrelid = 'xk_retype'::regclass AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
      );
      expect(columns.map((c) => [c.column_name, c.type])).toEqual([
        ["id", "double precision"],
        ["v", "bigint"],
        ["d", "numeric(30,4)"],
      ]);
      expect(await v2.getTable(fx.XkRetypeV2).findMany({} as never)).toEqual([
        { id: 1, v: "9007199254740991", d: "1.5000" },
      ]);
    } finally {
      await own.close();
      await dropPgDatabase(RETYPE_DB);
    }
  });
});
