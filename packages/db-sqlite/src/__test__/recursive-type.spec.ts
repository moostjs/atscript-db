import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { beforeAll, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let fx: any;
beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/recursive-type.as");
});
const newSpace = () => {
  const driver = new BetterSqlite3Driver(":memory:");
  return new DbSpace(() => new SqliteAdapter(driver));
};

// WHY: the object inside its own type got no columns, sync said "synced" and the first insert with
// one failed raw.
it("a type that contains itself is refused where its fields are columns", async () => {
  const space = newSpace();
  const message =
    '"root.child": its type contains itself, which has no end as columns — store it as one value with @db.json';
  expect(() => (space.getTable(fx.RecPlain) as any).fieldDescriptors).toThrow(message);
  await expect(new SchemaSync(space).run([fx.RecPlain])).rejects.toThrow(message);
});

it("@db.json stores it at any depth", async () => {
  const space = newSpace();
  expect((await new SchemaSync(space).run([fx.RecJson, fx.RecInner])).status).toBe("synced");
  const node = { name: "a", child: { name: "b", child: { name: "c" } } };
  const table = space.getTable(fx.RecJson) as any;
  await table.insertOne({ id: 1, root: node, list: [node] });
  expect(await table.findById(1)).toEqual({ id: 1, root: node, list: [node] });
  const inner = space.getTable(fx.RecInner) as any;
  await inner.insertOne({ id: 1, note: { text: "t", node } });
  expect(await inner.findById(1)).toEqual({ id: 1, note: { text: "t", node } });
});
