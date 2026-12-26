import { afterAll, beforeAll, describe, expect, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { defineOpLimitsCases } from "../../../db/test-kit/op-limits-cases";
import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import { dropMysqlDatabase, mysqlReachable, recreateMysqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const DB = "atscript_op_limits";
const reachable = await mysqlReachable();

let space: DbSpace;
let table: any;

describe.skipIf(!reachable)("[mysql live] field operators on fields with limits", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const fx: Record<string, any> = await import("./fixtures/op-limits.as");
    const driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
    space = new DbSpace(() => new MysqlAdapter(driver), { onClose: () => driver.close() });
    const result = await new SchemaSync(space).run([fx.OlCounter], { force: true });
    expect(result.status).not.toBe("error");
    table = space.getTable(fx.OlCounter);
  });

  afterAll(async () => {
    await space?.close();
    await dropMysqlDatabase(DB);
  });

  defineOpLimitsCases({ table: () => table, rollsBack: true });
});
