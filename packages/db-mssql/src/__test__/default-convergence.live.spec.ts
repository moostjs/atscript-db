import { describe, beforeAll, afterAll, beforeEach, afterEach, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";

import { defineDefaultConvergenceCases } from "../../../db/test-kit/default-convergence-cases";
import { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, quiet, recreateMssqlDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// A forced re-sync converges over every default kind (`fixtures/default-kinds.as`):
// SQL Server stores a default's text in its own form (`((1))`, `(N'it''s')`,
// `((12.50))`, `(datediff_big(…))`), which introspection reads back in the
// model's; a `@db.mssql.type` is compared in one spelling.

const DB = "atscript_p2_default_convergence";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

describe.skipIf(!reachable)("[mssql live] forced sync converges over every default kind", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/default-kinds.as");
  });

  beforeEach(async () => {
    driver = new MssqlDriver(await recreateMssqlDatabase(DB), { logger: quiet });
    space = new DbSpace(() => new MssqlAdapter(driver), { onClose: () => driver.close() });
  });

  afterEach(async () => {
    await space?.close();
  });

  afterAll(async () => {
    await dropMssqlDatabase(DB);
  });

  defineDefaultConvergenceCases(() => ({
    fx,
    space,
    indexes: true,
    dropMemberFk: async () => {
      const fk = await driver.get<{ name: string }>(
        `SELECT name AS "name" FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'dk_members')`,
      );
      await driver.exec(`ALTER TABLE "dk_members" DROP CONSTRAINT "${fk!.name}"`);
    },
    driftTeamNameDefault: () =>
      driver.exec(`ALTER TABLE "dk_teams" ADD CONSTRAINT "DF_hand" DEFAULT (N'zz') FOR "name"`),
  }));
});
