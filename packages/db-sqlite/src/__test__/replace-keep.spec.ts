import { randomBytes } from "node:crypto";
import { DbSpace } from "@atscript/db";
import { afterEach, beforeAll, beforeEach, describe } from "vite-plus/test";

import { replaceKeepCases, STORED } from "../../../db/src/__test__/replace-keep-cases";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
let driver: BetterSqlite3Driver;
let docs: any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/replace-keep.as");
});

beforeEach(async () => {
  driver = new BetterSqlite3Driver(":memory:");
  const space = new DbSpace(() => new SqliteAdapter(driver), {
    encryption: { defaultKeyId: "k", keys: { k: randomBytes(32) } },
  });
  const owners = space.getTable(fx.RkOwner) as any;
  docs = space.getTable(fx.RkDoc);
  await owners.ensureTable();
  await docs.ensureTable();
  await owners.insertMany([
    { id: 1, name: "o1" },
    { id: 2, name: "o2" },
  ]);
  await docs.insertOne(structuredClone(STORED));
});

afterEach(() => driver.close());

describe("[sqlite] replace with `keep`", () => {
  replaceKeepCases(() => docs);
});
