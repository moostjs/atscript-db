import { DbSpace } from "@atscript/db";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { PostgresAdapter } from "../postgres-adapter";
import { createMockDriver, prepareFixtures } from "./test-utils";

// The `keep` option of a replace: the kept columns are left out of the assignment.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/replace-keep.as");
});

/** The columns the replace UPDATE assigns, the key aside. */
async function assigned(row: object, keep?: string[]): Promise<string[]> {
  const driver = createMockDriver({ runResult: { affectedRows: 1 } } as any);
  const space = new DbSpace(() => new PostgresAdapter(driver as any));
  await (space.getTable(fx.RkDoc) as any).replaceOne(row, keep && { keep });
  const sqls = driver.calls.map((c: { sql: string }) => c.sql);
  const update = sqls.find((sql: string) => sql.startsWith("UPDATE"))!;
  const set = update.slice(update.indexOf(" SET ") + 5, update.indexOf(" WHERE "));
  return [...set.matchAll(/(?:^|, )"([^"]+)" = /g)]
    .map((m) => m[1]!)
    .filter((name) => name !== "id")
    .toSorted();
}

const ALL = ["code", "level", "memo", "ownerId", "revs", "title", "version"];
const PARTS = ["info__a", "info__b", "req__a", "req__b"];

describe("[postgres] replace with `keep`", () => {
  it("assigns every column but the kept ones; one part of an object on its own", async () => {
    const row = { id: 1, code: "c", req: { b: "b" }, ownerId: 1 };
    expect(await assigned(row)).toEqual([...ALL, ...PARTS].toSorted());
    expect(
      await assigned({ id: 1, title: "t" }, ["code", "level", "note", "ownerId", "info", "req"]),
    ).toEqual(["revs", "title", "version"]);
    const keep = ["code", "level", "note", "ownerId", "info.b", "req.b"];
    expect(await assigned({ id: 1, title: "t", info: { a: "A" } }, keep)).toEqual([
      "info__a",
      "revs",
      "title",
      "version",
    ]);
  });

  it("a carried value is assigned", async () => {
    const row = { id: 1, title: "t", code: "c", note: null };
    const keep = ["code", "level", "note", "ownerId", "info", "req"];
    expect(await assigned(row, keep)).toEqual(["code", "memo", "revs", "title", "version"]);
  });
});
