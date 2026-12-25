import { describe, beforeAll, afterAll, beforeEach, afterEach, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { defineRetainedRetypeCases } from "../../../db/test-kit/retained-retype-cases";
import { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, quiet, recreateMssqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Safe mode: a type change under the foreign key of a removed table it keeps
// waits; the next plain run drops the table, then retypes the column (its
// unique index lifted and restored).

const DB = "atscript_p2_retained_retype";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;

describe.skipIf(!reachable)(
  "[mssql live] safe mode: a retype under a kept removed table's FK",
  () => {
    beforeAll(async () => {
      await prepareFixtures();
      fx = await import("./fixtures/retained-retype.as");
    });

    beforeEach(async () => {
      driver = new MssqlDriver(await recreateMssqlDatabase(DB), { logger: quiet });
    });

    afterEach(async () => {
      await driver?.close();
    });

    afterAll(async () => {
      await dropMssqlDatabase(DB);
    });

    defineRetainedRetypeCases({
      fx: () => fx,
      space: () => new DbSpace(() => new MssqlAdapter(driver)),
      columnType: async (table, column) =>
        (
          await driver.get<{ t: string }>(
            `SELECT t.name AS "t" FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
            WHERE c.object_id = OBJECT_ID(?) AND c.name = ?`,
            [table, column],
          )
        )?.t,
      foreignKeys: (table) =>
        driver.all(`SELECT name FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(?)`, [
          table,
        ]),
      select: (table, columns) =>
        driver.all(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM "${table}" ORDER BY 1`),
    });
  },
);
