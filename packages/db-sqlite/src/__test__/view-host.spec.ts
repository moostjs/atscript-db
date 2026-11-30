import { describe, it, expect, beforeAll } from "vite-plus/test";
import { DbSpace, planHostSelect } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";

import { prepareFixtures, RecordingDriver } from "./test-utils";

// `@db.compute.host` on a real SQLite (since 0.1.205): the view has no column
// for a host field, a read selecting one reads its inputs instead, and a
// host computes the value after the read.

let fx: Record<string, any>;
let driver: RecordingDriver;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-host.as");
  driver = new RecordingDriver(new BetterSqlite3Driver(":memory:"));
  space = new DbSpace(() => new SqliteAdapter(driver));
  const result = await new SchemaSync(space).run(
    [fx.VhUser, fx.VhTask, fx.VhNote, fx.VhTaskRow, fx.VhTaskBadge],
    { force: true },
  );
  expect(result.entries.filter((e) => e.status === "error")).toEqual([]);
  await space.getTable(fx.VhUser).insertMany([{ id: 7, name: "Ann" }]);
  await space.getTable(fx.VhTask).insertMany([
    { id: 1, title: "Fix", status: "open", ownerId: 7, secret: "s1" },
    { id: 2, title: "Ship", status: "done" },
  ]);
  await space.getTable(fx.VhNote).insertMany([{ id: 1, body: "hi" }]);
});

describe("@db.compute.host on SQLite", () => {
  it("the view DDL has no column for a host field", () => {
    const ddl = driver.execs.find(
      (sql) => /CREATE VIEW/i.test(sql) && sql.includes("vh_task_rows"),
    );
    expect(ddl).toBeDefined();
    expect(ddl).not.toMatch(/ownerName|summary/);
  });

  it("selecting a host field reads its inputs — no host key reaches the SQL", async () => {
    driver.statements.length = 0;
    const rows = await space
      .getView(fx.VhTaskRow)
      .findMany({ filter: {}, controls: { $select: ["id", "ownerName"], $sort: { id: 1 } } });
    expect(rows).toEqual([
      { id: 1, ownerId: 7 },
      { id: 2, ownerId: null },
    ]);
    expect(driver.statements.join("\n")).not.toMatch(/ownerName/);
  });

  it("a host plans, reads, computes and strips — the neutral flow", async () => {
    const view = space.getView(fx.VhTaskRow);
    const users = space.getTable(fx.VhUser);
    const plan = planHostSelect(view, ["id", "ownerName"]);
    const rows = (await view.findMany({
      filter: {},
      controls: { $select: plan.select, $sort: { id: 1 } },
    } as never)) as Array<Record<string, unknown>>;
    const owners = (await users.findMany({ filter: {}, controls: {} })) as Array<{
      id: number;
      name: string;
    }>;
    const names = new Map(owners.map((u) => [u.id, u.name]));
    for (const row of rows) {
      if (plan.requested.includes("ownerName")) row.ownerName = names.get(row.ownerId as number);
      for (const key of plan.inputsOnly) delete row[key];
    }
    expect(rows).toEqual([{ id: 1, ownerName: "Ann" }, { id: 2 }]);
  });

  it("filtering by a host field is refused before any SQL", async () => {
    await expect(
      space.getView(fx.VhTaskRow).findMany({ filter: { summary: "x" }, controls: {} }),
    ).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path: "summary", code: "FIELD_HOST_COMPUTED" }],
    });
  });

  // An exclusion is inverted into a column list: a field without a column
  // (host-computed, @db.ignore) must not be in it — moost-db's write-only
  // seal makes `{ secret: 0 }` the default read of such a view.
  it("an exclusion on a view with host and write-only fields reads the columns only", async () => {
    const view = space.getView(fx.VhTaskRow);
    for (const $select of [{ secret: 0 }, { title: 0 }]) {
      const rows = await view.findMany({ filter: {}, controls: { $select, $sort: { id: 1 } } });
      expect(rows, JSON.stringify($select)).toHaveLength(2);
      expect(rows[0]).not.toHaveProperty("ownerName");
      expect(rows[0]).not.toHaveProperty(Object.keys($select)[0]!);
    }
  });

  it("an exclusion on a table with a @db.ignore field reads the columns only", async () => {
    const rows = await space
      .getTable(fx.VhNote)
      .findMany({ filter: {}, controls: { $select: { body: 0 } } });
    expect(rows).toEqual([{ id: 1 }]);
  });

  it("a view without a key: selecting only an input-free host field reads its first column, not every column", async () => {
    driver.statements.length = 0;
    const rows = await space
      .getView(fx.VhTaskBadge)
      .findMany({ filter: {}, controls: { $select: ["badge"] } });
    expect(rows).toEqual([{ title: "Fix" }, { title: "Ship" }]);
    expect(driver.statements.join("\n")).not.toMatch(/"status"|\*/);
  });
});
