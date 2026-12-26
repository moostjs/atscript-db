import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterAll, beforeAll, beforeEach, describe, expect } from "vite-plus/test";

import { ownerCases, ownerTables, ownerViews, seedOwners } from "../../../db/test-kit/owner-cases";
import { ownerProperty } from "../../../db/test-kit/owner-property";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let space: DbSpace;
let fx: Record<string, any>;

describe("[sqlite] the owner of a row", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/owned.as");
    const driver = new BetterSqlite3Driver(":memory:");
    space = new DbSpace(() => new SqliteAdapter(driver), { onClose: () => driver.close() });
    const types = [...ownerTables(fx), ...ownerViews(fx, true)];
    expect((await new SchemaSync(space).run(types)).status).not.toBe("error");
  });
  afterAll(() => space.close());
  beforeEach(() => seedOwners({ space, fx }));

  ownerCases(() => ({ space, fx }), { views: true });
  ownerProperty(() => ({ space, fx }), 40);
});
