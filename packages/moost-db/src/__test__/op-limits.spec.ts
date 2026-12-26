/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { createAdapter as createMemory } from "@atscript/db-memory";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import { SchemaSync } from "@atscript/db/sync";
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
  fx = await import("./fixtures/op-limits.as");
});

for (const kind of ["sqlite", "memory"] as const) {
  for (const over of ["OlItem", "OlRow"] as const) {
    // (the memory adapter has no views)
    if (kind === "memory" && over === "OlRow") continue;
    describe(`PATCH with $inc on a field with a limit (${kind}, ${over})`, () => {
      const boot = async () => {
        getMoostInfact()._cleanup();
        const space = spaces[kind]();
        const table = space.getTable(fx.OlItem) as any;
        if (kind === "memory") await table.ensureTable();
        else await new SchemaSync(space).run([fx.OlItem, fx.OlRow], { force: true });
        await table.insertMany([
          { id: 1, hours: 6 },
          { id: 2, hours: 1 },
        ]);
        const prefix = `ol${++seq}`;
        @TableController(space.get(fx[over]) as any, prefix)
        @Inherit()
        class Items extends AsDbController<any> {}
        const http = await bootHttp(Items);
        return {
          table,
          patch: (body: unknown) => http("PATCH" as never, `/${prefix}`, body as never),
        };
      };

      it("answers the 400 of the plain value, and writes nothing", async () => {
        const { table, patch } = await boot();
        const plain = await patch({ id: 1, hours: 105 });
        const res = await patch({ id: 1, hours: { $inc: 99 } });
        expect(res).toMatchObject({
          status: 400,
          body: { errors: [{ path: "hours", code: "MAX", params: { max: 40, actual: 105 } }] },
        });
        expect(res.body).toEqual(plain.body);
        expect((await table.findById(1)).hours).toBe(6);
        expect(await patch([{ id: 1, hours: { $inc: 99 } }, { id: 2 }])).toMatchObject({
          status: 400,
          body: { errors: [{ path: "[0].hours" }] },
        });
      });

      it("a result inside, a missing row, a stale version", async () => {
        const { table, patch } = await boot();
        expect(await patch({ id: 1, hours: { $inc: 34 } })).toMatchObject({
          status: 200,
          body: { matchedCount: 1 },
        });
        expect((await table.findById(1)).hours).toBe(40);
        expect(await patch({ id: 9, hours: { $inc: 99 } })).toMatchObject({
          status: 200,
          body: { matchedCount: 0 },
        });
        expect((await patch({ id: 1, hours: { $inc: 99 }, version: 0 })).status).toBe(409);
      });
    });
  }
}
