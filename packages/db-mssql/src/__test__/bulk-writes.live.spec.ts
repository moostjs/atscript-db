import { describe, expect, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import {
  defineBulkWritesCases,
  type TBulkWriteTables,
} from "../../../db/test-kit/bulk-writes-cases";
import { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, recreateMssqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// The shared bounded-write / `@db.onUpdate.inc` / bulk-validation cases on a
// live SQL Server: bounded writes run natively (a TOP (n) CTE) and atomically;
// cascades run in Atscript DB (the foreign keys are NO ACTION).

const DB = "atscript_1b_bulk_writes";
const quiet = { warn: () => undefined };

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let space: DbSpace;
let t: TBulkWriteTables;

describe.skipIf(!reachable)("[mssql live] bounded writes, @db.onUpdate.inc, bulk payloads", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/bulk-writes.as");
    const driver = new MssqlDriver(await recreateMssqlDatabase(DB), { logger: quiet });
    space = new DbSpace(() => new MssqlAdapter(driver), { onClose: () => driver.close() });
    t = {
      tasks: space.getTable(fx.BwTask),
      owners: space.getTable(fx.BwOwner),
      items: space.getTable(fx.BwItem),
    };
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  beforeEach(async () => {
    const result = await new SchemaSync(space).run([fx.BwTask, fx.BwOwner, fx.BwItem, fx.BwBoard], {
      force: true,
    });
    expect(result.status).not.toBe("error");
    await t.items.deleteMany({});
    await t.owners.deleteMany({});
    await t.tasks.deleteMany({});
    const boards = space.getTable(fx.BwBoard);
    await boards.updateMany({}, { parentOrg: null, parentCode: null } as never);
    await boards.deleteMany({});
  });

  defineBulkWritesCases({
    tables: () => t,
    boards: () => space.getTable(fx.BwBoard),
    bounded: "native",
    cascade: "application",
    atomic: true,
  });
});
