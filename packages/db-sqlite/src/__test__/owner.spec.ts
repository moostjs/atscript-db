import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterAll, beforeAll, describe, expect } from "vite-plus/test";

import { ownerSuite, ownerTables, ownerViews } from "../../../db/test-kit/owner-cases";
import { ownerAdoption } from "../../../db/test-kit/owner-adoption";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let space: DbSpace;
let reopen: () => DbSpace;
let fx: Record<string, any>;

describe("[sqlite] the owner of a row", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/owned.as");
    const driver = new BetterSqlite3Driver(":memory:");
    reopen = () => new DbSpace(() => new SqliteAdapter(driver));
    space = new DbSpace(() => new SqliteAdapter(driver), { onClose: () => driver.close() });
    const types = [...ownerTables(fx), ...ownerViews(fx, true)];
    expect((await new SchemaSync(space).run(types)).status).not.toBe("error");
  });
  afterAll(() => space.close());

  ownerSuite(() => ({ space, fx }), { views: true, rounds: 40, reopen: () => reopen() });

  describe("later", () => {
    let later: Record<string, any>;
    const driver = new BetterSqlite3Driver(":memory:");
    beforeAll(async () => {
      later = await import("./fixtures/owned-later.as");
    });
    afterAll(() => driver.close());
    ownerAdoption(
      () => new DbSpace(() => new SqliteAdapter(driver)),
      () => later,
    );
  });
});
