import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// `@db.sync.method 'recreate'`: the table is rebuilt under a temporary name
// and swapped in, in one transaction — the inbound foreign key lifted and
// put back, a float turned into text without losing digits, the identity
// going on past the ids of deleted rows, the constraints named after the
// table. A copy that fails leaves everything as it was.

const DB = "atscript_p2_recreate";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const table = (type: unknown): any => space.getTable(type as any);

/** The constraints of `name`, sorted. */
async function constraints(name: string): Promise<string[]> {
  const rows = await driver.all<{ name: string }>(
    `SELECT name AS "name" FROM sys.objects WHERE parent_object_id = OBJECT_ID(?) ORDER BY name`,
    [name],
  );
  return rows.map((r) => r.name);
}

/** The table `rc_tasks`' foreign key references, `undefined` without one. */
const taskFkTarget = async () =>
  (
    await driver.get<{ t: string }>(
      `SELECT OBJECT_NAME(referenced_object_id) AS "t" FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'rc_tasks')`,
    )
  )?.t;

/** Tables left from a recreate. */
const leftovers = async () =>
  (
    await driver.all<{ name: string }>(
      `SELECT name AS "name" FROM sys.tables WHERE name LIKE N'rc\\_projects\\_\\_tmp%' ESCAPE '\\'`,
    )
  ).map((r) => r.name);

describe.skipIf(!reachable)("[mssql live] recreate", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/recreate.as");
    ({ driver, space } = await openMssqlSpace(DB));
    const result = await new SchemaSync(space).run([fx.RcProjectV1, fx.RcTaskV1], { force: true });
    expect(result.status).toBe("synced");
    await driver.exec(
      `INSERT INTO "rc_projects" ("title", "priority") VALUES (N'Alpha', 1), (N'Beta', 3.14159265358979), (N'Gamma', NULL), (N'Delta', 2)`,
    );
    await driver.exec(`DELETE FROM "rc_projects" WHERE "id" = 4`);
    await driver.exec(`INSERT INTO "rc_tasks" ("projectId") VALUES (1), (2)`);
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("rebuilds the table with its rows, names, identity and inbound foreign key", async () => {
    const models = [fx.RcProjectV2, fx.RcTaskV2];
    const result = await new SchemaSync(space).run(models, { force: true });
    expect(result.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
    expect(result.status).toBe("synced");
    expect(result.entries.find((e) => e.name === "rc_projects")!.recreated).toBe(true);

    expect(
      await driver.all(
        `SELECT "id", "title", "status", "priority" FROM "rc_projects" ORDER BY "id"`,
      ),
    ).toEqual([
      { id: 1, title: "Alpha", status: "active", priority: "1" },
      { id: 2, title: "Beta", status: "active", priority: "3.14159265358979" },
      { id: 3, title: "Gamma", status: "active", priority: null },
    ]);
    expect(await constraints("rc_projects")).toEqual(["DF_rc_projects_status", "PK_rc_projects"]);
    expect(await taskFkTarget()).toBe("rc_projects");
    expect(await leftovers()).toEqual([]);

    // the id of the deleted row is not given again
    const { insertedId } = await table(fx.RcProjectV2).insertOne({ title: "Epsilon" });
    expect(insertedId).toBe(5);
    await expect(driver.exec(`INSERT INTO "rc_tasks" ("projectId") VALUES (99)`)).rejects.toThrow(
      /FOREIGN KEY/,
    );

    const again = await new SchemaSync(space).plan(models, { force: true });
    expect(again.entries.every((e) => e.status === "in-sync")).toBe(true);
  });

  it("a copy that fails leaves the table, its rows and the foreign key as they were", async () => {
    const result = await new SchemaSync(space).run([fx.RcProjectV3, fx.RcTaskV3], {
      force: true,
      onError: "silent",
    });
    expect(result.status).toBe("failed");
    const entry = result.entries.find((e) => e.name === "rc_projects")!;
    expect(entry.status).toBe("error");
    expect(entry.errors.join(" ")).toMatch(/Alpha|convert/i);
    expect(await leftovers()).toEqual([]);
    const type = await driver.get<{ t: string }>(
      `SELECT t.name AS "t" FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id WHERE c.object_id = OBJECT_ID(N'rc_projects') AND c.name = N'title'`,
    );
    expect(type?.t).toBe("nvarchar");
    expect((await driver.get<{ n: number }>(`SELECT COUNT(*) AS "n" FROM "rc_projects"`))?.n).toBe(
      4,
    );
    expect(await taskFkTarget()).toBe("rc_projects");
    expect(await constraints("rc_projects")).toEqual(["DF_rc_projects_status", "PK_rc_projects"]);
  });
});
