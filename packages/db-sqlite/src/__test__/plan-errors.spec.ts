import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

// `asc db sync` goes by the status of the plan: "up-to-date" ends with exit code 0
describe("SQLite: a plan with an error is never up to date", () => {
  let driver: BetterSqlite3Driver;
  let sync: SchemaSync;

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/plan-errors.as");
  });

  beforeEach(() => {
    driver = new BetterSqlite3Driver(":memory:");
    sync = new SchemaSync(new DbSpace(() => new SqliteAdapter(driver)));
  });

  afterEach(() => driver.close());

  const run = (types: any[], safe = false) => sync.run(types, { safe, onError: "silent" });

  it("a rename conflict that the hash of the models does not show", async () => {
    await run([fx.PeTask, fx.PePerson]);
    await run([fx.PeTaskNewName, fx.PePerson], true);
    expect((await sync.plan([fx.PeTaskNewName, fx.PePerson], { safe: true })).status).toBe(
      "up-to-date",
    );

    const plan = await sync.plan([fx.PeTaskRenamed, fx.PePerson], { safe: true });
    expect(plan.entries.filter((e) => e.hasErrors).map((e) => [e.name, e.errors])).toEqual([
      [
        "pe_tasks",
        [
          'Column rename conflict on pe_tasks: cannot rename "hours" → "estimate" because "estimate" already exists. ' +
            'Copy the values you still need from "hours" to "estimate" yourself, then remove @db.column.renamed from "estimate".',
        ],
      ],
    ]);
    expect(plan.status).toBe("changes-needed");
  });

  it("an external view that is still missing", async () => {
    const types = [fx.PePerson, fx.PeLegacy];
    expect((await run(types)).status).toBe("failed");

    const plan = await sync.plan(types);
    expect(plan.entries.filter((e) => e.hasErrors).map((e) => e.name)).toEqual(["pe_legacy"]);
    expect(plan.status).toBe("changes-needed");
  });
});
