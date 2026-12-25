import { beforeAll, describe, expect, it } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { rewriteRowsStep, SchemaSync } from "@atscript/db/sync";

import { defineAppendOnlyCases } from "../../../db/test-kit/append-only-cases";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
let space: DbSpace;
const models = () => [fx.AoAccount, fx.AoEntry, fx.AoLine, fx.AoTag, fx.AoLink];

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/append-only.as");
  const driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver));
  await new SchemaSync(space).run(models(), { force: true });
});

describe("[sqlite] an append-only table", () => {
  defineAppendOnlyCases(() => ({
    accounts: space.getTable(fx.AoAccount),
    entries: space.getTable(fx.AoEntry),
    lines: space.getTable(fx.AoLine),
    tags: space.getTable(fx.AoTag),
    links: space.getTable(fx.AoLink),
  }));

  it("lets a data step of the sync rewrite its rows", async () => {
    const step = rewriteRowsStep(fx.AoEntry, {
      field: "note",
      map: (note: string | null) => note ?? "none",
    });
    await new SchemaSync(space).run(models(), { force: true, dataSteps: [step] });
    const entries = space.getTable(fx.AoEntry) as any;
    expect(await entries.count({ filter: { note: null } })).toBe(0);
    expect(await entries.count({ filter: { note: "none" } })).toBeGreaterThan(0);
  });
});
