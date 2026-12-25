import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, quiet, recreateMssqlDatabase } from "./live-server";
import { expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Rule 23 across a compatibility-level change (SQL Server 2025 only: 2022
// cannot reach 170). A view and a derived column made at 160 read JSON leaves
// lax; once the database is at 170, the next sync alters the view to read
// them by their JSON type. A derived column keeps the read it was made with
// until it is rebuilt (its type, path or kind changes): a documented limit.

const DB = "atscript_r22_json_compat";

const reachable = await mssqlReachable();

let views: Record<string, any>;
let derived: Record<string, any>;
let url: string;

/** Runs `sql` on a driver of its own (its server facts read before the statement). */
async function exec(sql: string): Promise<void> {
  const driver = new MssqlDriver(url, { logger: quiet });
  try {
    await driver.exec(sql);
  } finally {
    await driver.close();
  }
}

/** Syncs the fixtures on a fresh driver (it reads the compatibility level anew); the definitions of the view and of `vip`. */
async function syncAndRead(): Promise<{ compat: number; view: string; vip: string }> {
  const driver = new MssqlDriver(url, { logger: quiet });
  const space = new DbSpace(() => new MssqlAdapter(driver), { onClose: () => driver.close() });
  try {
    const types = [views.VwOrder, views.VwDoneDocs, derived.DvOrder];
    expectSynced(await new SchemaSync(space).run(types, { force: true }));
    const view = await driver.get<{ d: string }>(
      `SELECT OBJECT_DEFINITION(OBJECT_ID(N'vw_done_docs')) AS "d"`,
    );
    const vip = await driver.get<{ d: string }>(
      `SELECT definition AS "d" FROM sys.computed_columns WHERE object_id = OBJECT_ID(N'dv_orders') AND name = N'vip'`,
    );
    return {
      compat: (await driver.serverInfo()).compatibilityLevel,
      view: view!.d,
      vip: vip!.d,
    };
  } finally {
    await space.close();
  }
}

describe.skipIf(!reachable)("[mssql live] rule 23 across a compatibility-level change", () => {
  beforeAll(async () => {
    await prepareFixtures();
    views = await import("./fixtures/views.as");
    derived = await import("./fixtures/derived.as");
    url = await recreateMssqlDatabase(DB);
  });

  afterAll(async () => {
    await dropMssqlDatabase(DB);
  });

  it("a view made at 160 is altered at the next sync at 170; a derived column keeps its read", async (ctx) => {
    const probe = new MssqlDriver(url, { logger: quiet });
    const native = (await probe.serverInfo().finally(() => probe.close())).compatibilityLevel;
    if (native < 170) ctx.skip();

    await exec(`ALTER DATABASE CURRENT SET COMPATIBILITY_LEVEL = 160`);
    const lax = await syncAndRead();
    expect(lax.compat).toBe(160);
    expect(lax.view).not.toContain("WITH ARRAY WRAPPER");
    expect(lax.vip).not.toContain("WITH ARRAY WRAPPER");

    await exec(`ALTER DATABASE CURRENT SET COMPATIBILITY_LEVEL = ${native}`);
    const typed = await syncAndRead();
    expect(typed.compat).toBe(native);
    expect(typed.view).toContain("WITH ARRAY WRAPPER");
    expect(typed.vip).toBe(lax.vip);
  });
});
