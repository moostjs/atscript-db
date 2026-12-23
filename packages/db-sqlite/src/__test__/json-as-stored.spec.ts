import { randomBytes } from "node:crypto";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterEach, beforeAll, beforeEach, describe } from "vite-plus/test";

import { defineJsonAsStoredCases } from "../../../db/test-kit/json-as-stored-cases";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

describe("[sqlite] a value stored whole", () => {
  let fx: any;
  let driver: BetterSqlite3Driver;
  let space: DbSpace;

  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/json-as-stored.as");
  });

  beforeEach(async () => {
    driver = new BetterSqlite3Driver(":memory:");
    space = new DbSpace(() => new SqliteAdapter(driver), {
      encryption: { defaultKeyId: "k1", keys: { k1: randomBytes(32) } },
    });
    await new SchemaSync(space).run([fx.JasItem, fx.JasView], { force: true });
  });

  afterEach(() => driver.close());

  defineJsonAsStoredCases(
    () => space.getTable(fx.JasItem),
    () => space.getView(fx.JasView),
    { selectsParts: false },
  );
});
