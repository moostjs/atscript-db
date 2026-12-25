/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { createAdapter as createMemory } from "@atscript/db-memory";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import { getMoostInfact, Inherit } from "moost";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;
const spaces = { sqlite: () => createSqlite(":memory:"), memory: () => createMemory() };
let seq = 0;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/write-keys.as");
});

async function boot(space: keyof typeof spaces) {
  getMoostInfact()._cleanup();
  const table = spaces[space]().getTable(fx.WkItem) as any;
  await table.ensureTable();
  const settings = { sizes: [1], deep: { tags: ["x"] } };
  await table.insertMany([
    { id: 1, code: "a", rank: 1, left: "l", right: "r", name: "one", settings },
    { id: 2, left: "l", name: "two" },
    { id: 3, name: "three" },
  ]);
  const prefix = `wk${++seq}`;
  @TableController(table, prefix)
  @Inherit()
  class Items extends AsDbController<any> {}
  const http = await bootHttp(Items);
  const send = (method: string, body: unknown) =>
    http(method as never, `/${prefix}`, body as never);
  const rows = () => table.findMany({ filter: {}, controls: { $sort: { id: 1 } } });
  return { send, rows, table };
}

for (const space of ["sqlite", "memory"] as const) {
  describe(space, () => {
    // WHY: any number of rows hold no value in an optional unique field, so a
    // `null` there picked one of them, and the request changed a stranger's row.
    it("null in a unique field identifies no row", async () => {
      const { send, rows } = await boot(space);
      const before = await rows();
      for (const method of ["PATCH", "PUT"]) {
        for (const key of [{ code: null }, { rank: null }, { left: "l", right: null }]) {
          for (const body of [{ ...key, name: "changed" }, [{ ...key, name: "changed" }]]) {
            const res = await send(method, body);
            const at = `${method} ${JSON.stringify(body)}`;
            expect(res.status, `${at} ${JSON.stringify(res.body)}`).toBeGreaterThanOrEqual(400);
            expect(res.status, at).toBeLessThan(500);
          }
        }
      }
      expect(await rows()).toEqual(before);
    });

    it("a patch without its key is a malformed request, no missing row", async () => {
      const { send } = await boot(space);
      const message = 'Missing primary key field "id" in payload';
      expect(await send("PATCH", { name: "x" })).toMatchObject({
        status: 400,
        body: { code: "INVALID_QUERY", errors: [{ path: "id", message, code: "INVALID_QUERY" }] },
      });
    });

    it("a null next to a key that names a row is a value to write", async () => {
      const { send, rows } = await boot(space);
      expect((await send("PATCH", { code: "a", rank: null, name: "x" })).status).toBe(200);
      expect((await send("PATCH", { id: 2, code: null, name: "y" })).status).toBe(200);
      const [one, two] = await rows();
      expect(one).toMatchObject({ id: 1, code: "a", name: "x" });
      expect(one.rank ?? null).toBeNull();
      expect(two).toMatchObject({ id: 2, name: "y" });
    });

    it("a field operator identifies no row either", async () => {
      const { send, rows } = await boot(space);
      const before = await rows();
      for (const body of [
        { id: { $inc: 1 }, name: "x" },
        { id: { $inc: 1 }, code: "a", name: "x" },
        { rank: { $mul: 2 }, name: "x" },
      ]) {
        const res = await send("PATCH", body);
        expect([400, 404], JSON.stringify(res)).toContain(res.status);
        expect(JSON.stringify(res.body)).toContain("Missing primary key field");
      }
      expect(await rows()).toEqual(before);
      expect((await send("PATCH", { id: 1, rank: { $inc: 4 } })).status).toBe(200);
      expect((await rows())[0].rank).toBe(5);
    });

    // WHY: the column is written whole, so the operator itself was stored.
    it("array operators inside a @db.json field are refused at any depth", async () => {
      const { send, rows } = await boot(space);
      const before = await rows();
      for (const [path, settings] of [
        ["settings.sizes", { sizes: { $insert: [2] }, deep: { tags: [] } }],
        ["settings.deep.tags", { sizes: [], deep: { tags: { $replace: ["y"] } } }],
      ] as const) {
        const res = await send("PATCH", { id: 1, settings });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ errors: [{ path, code: "ARRAY_OP_ON_JSON" }] });
      }
      expect(await rows()).toEqual(before);
      const settings = { sizes: [7], deep: { tags: ["z"] } };
      expect((await send("PATCH", { id: 1, settings })).status).toBe(200);
      expect((await rows())[0].settings).toEqual(settings);
    });

    it("a row that names no column is stored with the defaults", async () => {
      const { send, rows, table } = await boot(space);
      expect((await send("POST", {})).body).toMatchObject({ insertedId: 4 });
      expect((await send("POST", [{}, {}])).body).toMatchObject({ insertedIds: [5, 6] });
      await table.insertMany([{}, { name: "seven" }], { onConflict: "ignore" });
      expect((await rows()).map((r: { id: number }) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });
  });
}

// WHY: a child table without a primary key left only the parent in the filter,
// so removing one child removed them all.
describe("nested $remove", () => {
  async function family() {
    getMoostInfact()._cleanup();
    const db = createSqlite(":memory:");
    const tables = [fx.WkParent, fx.WkLoose, fx.WkKid].map((type) => db.getTable(type) as any);
    for (const table of tables) await table.ensureTable();
    const [parents, loose, kids] = tables;
    await parents.insertOne({ id: 1, name: "p" });
    await loose.insertMany([
      { code: "a", parentId: 1 },
      { code: "b", parentId: 1 },
    ]);
    await kids.insertMany([
      { id: 1, code: "a", parentId: 1 },
      { id: 2, code: "b", parentId: 1 },
    ]);
    const prefix = `wkp${++seq}`;
    @TableController(parents, prefix)
    @Inherit()
    class Parents extends AsDbController<any> {}
    const http = await bootHttp(Parents);
    const patch = (body: unknown) => http("PATCH" as never, `/${prefix}`, body as never);
    const count = async () => [await loose.count({ filter: {} }), await kids.count({ filter: {} })];
    return { patch, count, parents };
  }

  it("is refused for a child table without a primary key; $replace takes the remaining ones", async () => {
    const { patch, count, parents } = await family();
    const res = await patch({ id: 1, name: "x", loose: { $remove: [{ code: "a" }] } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body).toMatchObject({ errors: [{ path: "loose.$remove" }] });
    expect(await count()).toEqual([2, 2]);
    expect((await parents.findById(1)).name).toBe("p");
    expect((await patch({ id: 1, loose: { $replace: [{ code: "b" }] } })).status).toBe(200);
    expect(await count()).toEqual([1, 2]);
  });

  it("removes the child its key names, and refuses an entry without one", async () => {
    const { patch, count } = await family();
    const res = await patch({ id: 1, kids: { $remove: [{ id: 1 }, { code: "b" }] } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).toContain("kids.$remove[1].id");
    expect(await count()).toEqual([2, 2]);
    expect((await patch({ id: 1, kids: { $remove: [{ id: 1 }] } })).status).toBe(200);
    expect(await count()).toEqual([2, 1]);
  });
});
