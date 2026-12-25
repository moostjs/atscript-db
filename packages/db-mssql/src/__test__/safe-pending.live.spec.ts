import { afterAll, afterEach, beforeAll, beforeEach, describe, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { defineSafePendingCases } from "../../../db/test-kit/safe-pending-cases";
import { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, quiet, recreateMssqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// A removed field in safe mode stays pending, with every other kind of change
// next to it (index, foreign key, rebuild, rename): the shared cases.

const DB = "atscript_p2_safe_pending";
const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;

describe.skipIf(!reachable)("[mssql live] a removed field in safe mode", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/safe-pending.as");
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
  defineSafePendingCases({
    fx: () => fx,
    space: () => new DbSpace(() => new MssqlAdapter(driver)),
    columns: async (table) => {
      const rows = await driver.all<{ name: string }>(
        `SELECT name AS "name" FROM sys.columns WHERE object_id = OBJECT_ID(?) ORDER BY column_id`,
        [table],
      );
      return rows.map((c) => c.name);
    },
    fkRebuilds: false,
  });
});
