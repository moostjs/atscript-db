import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from "vite-plus/test";

import { ownerCases, ownerTables, ownerViews, seedOwners } from "../../../db/test-kit/owner-cases";
import { ownerProperty } from "../../../db/test-kit/owner-property";
import { MysqlAdapter } from "../mysql-adapter";
import { Mysql2Driver } from "../mysql2-driver";
import { dropMysqlDatabase, mysqlReachable, recreateMysqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const DB = "atscript_owner";
const reachable = await mysqlReachable();

let space: DbSpace;
let fx: Record<string, any>;

describe.skipIf(!reachable)("[mysql live] the owner of a row", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/owned.as");
    const driver = new Mysql2Driver(await recreateMysqlDatabase(DB));
    space = new DbSpace(() => new MysqlAdapter(driver), { onClose: () => driver.close() });
    const types = [...ownerTables(fx), ...ownerViews(fx, true)];
    const result = await new SchemaSync(space).run(types, { force: true });
    expect(result.status).not.toBe("error");
  });

  afterAll(async () => {
    await space?.close();
    await dropMysqlDatabase(DB);
  });

  beforeEach(() => seedOwners({ space, fx }));

  ownerCases(() => ({ space, fx }), { views: true, padsTexts: true });
  ownerProperty(() => ({ space, fx }), 6);
});
