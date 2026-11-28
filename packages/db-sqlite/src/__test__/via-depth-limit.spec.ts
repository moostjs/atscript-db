import { beforeAll, beforeEach, afterEach, expect } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { defineViaDepthLimitCases } from "../../../db/test-kit/via-depth-limit-cases";
import { prepareFixtures } from "./test-utils";

// `@db.depth.limit` on `@db.rel.via` nested writes (since 0.1.199).

let fx: Record<string, any>;
let driver: BetterSqlite3Driver;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/via-depth.as");
});

beforeEach(async () => {
  driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver));
  const types = Object.values(fx).filter((v) => typeof v === "function");
  expect((await new SchemaSync(space).run(types as never, { force: true })).status).toBe("synced");
});

afterEach(() => driver.close());

defineViaDepthLimitCases(() => ({ fx, space }));
