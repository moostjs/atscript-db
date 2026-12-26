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

      it("answers a 400 with the limit, not the stored number, and writes nothing", async () => {
        const { table, patch } = await boot();
        const res = await patch({ id: 1, hours: { $inc: 99 } });
        expect(res).toMatchObject({
          status: 400,
          body: {
            errors: [
              {
                path: "hours",
                code: "FIELD_OP_MAX",
                params: { max: 40 },
                message: "The result must be at most 40",
              },
            ],
          },
        });
        expect(JSON.stringify(res.body)).not.toMatch(/105|\b6\b/);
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

describe("PATCH with $inc on a field with a limit that the caller cannot read", () => {
  const boot = async (members: (base: typeof AsDbController<any>) => any) => {
    getMoostInfact()._cleanup();
    const space = createSqlite(":memory:");
    await new SchemaSync(space).run([fx.OlSafe, fx.OlDrawer], { force: true });
    const table = space.getTable(fx.OlSafe) as any;
    await table.insertOne({ id: 1, pin: 9000, margin: 9000, tries: 0 });
    await (space.getTable(fx.OlDrawer) as any).insertOne({ id: 5, safeId: 1, code: 9000 });
    const prefix = `ol${++seq}`;
    const Safes = members(AsDbController);
    TableController(table, prefix)(Safes);
    Inherit()(Safes);
    const http = await bootHttp(Safes);
    return {
      table,
      patch: (body: unknown) => http("PATCH" as never, `/${prefix}`, body as never),
    };
  };
  const plain = (Base: typeof AsDbController<any>) => class Safes extends Base {};
  const refused = (field: string) => ({
    status: 400,
    body: { errors: [{ path: field, code: "FIELD_OP_UNREADABLE", params: { field } }] },
  });

  it("write-only: the same answer below and past the limit, for one row, many, a nested one", async () => {
    const { table, patch } = await boot(plain);
    for (const by of [1, 5000]) {
      expect(await patch({ id: 1, pin: { $inc: by } })).toMatchObject(refused("pin"));
      expect(await patch([{ id: 1, pin: { $inc: by } }, { id: 1 }])).toMatchObject(refused("pin"));
      expect(await patch({ id: 1, pin: { $dec: -by } })).toMatchObject(refused("pin"));
      expect(await patch({ id: 77, pin: { $mul: by } })).toMatchObject(refused("pin"));
      expect(
        await patch({ id: 1, drawers: { $update: [{ id: 5, code: { $inc: by } }] } }),
      ).toMatchObject(refused("drawers.code"));
    }
    expect((await table.findById(1)).pin).toBe(9000);
  });

  it("a plain value, a field without a limit, a readable field", async () => {
    const { table, patch } = await boot(plain);
    const body = { id: 1, pin: 1234, tries: { $inc: 1 }, margin: { $inc: 999 } };
    expect((await patch(body)).status).toBe(200);
    expect(await table.findById(1)).toMatchObject({ pin: 1234, tries: 1, margin: 9999 });
  });

  it("hidden by hasField(), or by readableFields() alone", async () => {
    const hidden = await boot(
      (Base) =>
        class Safes extends Base {
          protected hasField(path: string) {
            return path !== "margin" && super.hasField(path);
          }
        },
    );
    expect(await hidden.patch({ id: 1, margin: { $inc: 1 } })).toMatchObject(refused("margin"));

    const asked: string[][] = [];
    const layer = await boot(
      (Base) =>
        class Safes extends Base {
          protected async readableFields(paths: readonly string[]) {
            asked.push([...paths]);
            return paths.filter((path) => path !== "margin");
          }
        },
    );
    expect(await layer.patch({ id: 1, margin: { $inc: 1 } })).toMatchObject(refused("margin"));
    expect((await layer.patch({ id: 1, margin: 5 })).status).toBe(200);
    expect(asked).toEqual([["margin"]]);
  });

  it("an operator that onWrite adds is the server's, one that it drops is gone", async () => {
    const { table, patch } = await boot(
      (Base) =>
        class Safes extends Base {
          protected onWrite(_action: string, data: any) {
            const { margin: _, ...rest } = data;
            return { ...rest, pin: { $inc: 1 } };
          }
          protected hasField(path: string) {
            return path !== "margin" && super.hasField(path);
          }
        },
    );
    expect((await patch({ id: 1, margin: { $inc: 1 } })).status).toBe(200);
    expect(await table.findById(1)).toMatchObject({ pin: 9001, margin: 9000 });
  });
});
