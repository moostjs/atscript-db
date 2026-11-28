import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { ValidatorError } from "@atscript/typescript/utils";
import { SchemaSync } from "@atscript/db/sync";

import { SqliteAdapter } from "../sqlite-adapter";
import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { prepareFixtures } from "./test-utils";

// The data of a `@db.rel.to` relation in a patch patches the related row with
// the related table's own rules: array operators on its top-level arrays,
// its merge strategy, its `@db.json` fields. A table's flatten stops at its
// navigation properties (since 0.1.198), so the validator reads those paths
// in the related table's own flat map.

let fx: Record<string, any>;
let driver: BetterSqlite3Driver;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/nested-to-array-ops.as");
});

beforeEach(async () => {
  driver = new BetterSqlite3Driver(":memory:");
  space = new DbSpace(() => new SqliteAdapter(driver));
  const types = [fx.NtaAuthor, fx.NtaPost];
  expect((await new SchemaSync(space).run(types, { force: true })).status).toBe("synced");
  await t(fx.NtaAuthor).insertOne({
    id: 1,
    name: "Ann",
    tags: ["a"],
    links: [{ url: "u1", label: "one" }],
  });
  await t(fx.NtaPost).insertOne({ id: 10, title: "Hello", authorId: 1 });
});

afterEach(() => {
  driver.close();
});

const t = (type: unknown) => space.getTable(type as never) as any;
const author = async () => t(fx.NtaAuthor).findById(1);

describe("array operators in nested TO patch data", () => {
  it("$insert into the related row's top-level array", async () => {
    await t(fx.NtaPost).updateOne({ id: 10, author: { tags: { $insert: ["b"] } } });
    expect((await author()).tags).toEqual(["a", "b"]);
  });

  it("$update items of a merge-strategy array are partial, as in the related table", async () => {
    await t(fx.NtaPost).updateOne({
      id: 10,
      author: { links: { $update: [{ url: "u1", note: "n" }] } },
    });
    expect((await author()).links).toEqual([{ url: "u1", label: "one", note: "n" }]);
  });

  it("a field operator on a @db.json field of the related row is refused", async () => {
    const before = await author();
    const error = await t(fx.NtaPost)
      .updateOne({ id: 10, author: { settings: { $inc: 1 } } })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidatorError);
    expect(error.errors[0]).toMatchObject({ path: "author.settings", code: "FIELD_OP_CONTEXT" });
    expect(await author()).toEqual(before);
  });
});
