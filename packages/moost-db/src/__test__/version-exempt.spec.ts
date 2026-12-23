import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import { createAdapter as createMemory } from "@atscript/db-memory";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import type { DbSpace } from "@atscript/db";
import { HttpError } from "@moostjs/event-http";

import { AsDbController } from "../as-db.controller";
import { createMockApp, prepareFixtures } from "./test-utils";

/**
 * `@db.column.version.exempt` through HTTP PATCH / PUT (since 0.1.150): the
 * schema rule applies unchanged — a body without `version` that patches only
 * exempt fields does not bump; with `version` it is `$cas` (check + bump).
 */

let VxRecord: any;

beforeAll(async () => {
  await prepareFixtures();
  VxRecord = (await import("./fixtures/version-exempt.as")).VxRecord;
});

describe.each([
  { name: "memory", create: () => createMemory(), sql: false },
  { name: "sqlite", create: () => createSqlite(":memory:"), sql: true },
])("version-exempt over HTTP CRUD — $name", ({ create, sql }) => {
  const spaces: DbSpace[] = [];
  afterAll(async () => {
    for (const space of spaces) await space.close();
  });

  async function setup() {
    const space = create();
    spaces.push(space);
    const table = space.getTable(VxRecord);
    if (sql) await space.getAdapter(VxRecord).ensureTable();
    await table.insertMany([
      { id: 1, title: "a", status: "open", score: 0 },
      { id: 2, title: "b", status: "open", score: 0 },
    ] as never);
    const controller = new AsDbController(createMockApp(), table as any);
    const version = async (id: number) =>
      ((await table.findOne({ filter: { id }, controls: {} })) as any).version as number;
    return { controller, table, version };
  }

  it("PATCH {id, score} without version keeps the version", async () => {
    const { controller, version } = await setup();
    const result = (await controller.update({ id: 1, score: 7 })) as any;
    expect(result.matchedCount).toBe(1);
    expect(await version(1)).toBe(0);
  });

  it("PATCH {id, score, version} is a CAS write: bumps, stale → 409", async () => {
    const { controller, version } = await setup();
    await controller.update({ id: 1, score: 7, version: 0 });
    expect(await version(1)).toBe(1);
    const err = await controller.update({ id: 1, score: 8, version: 0 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).body.statusCode).toBe(409);
  });

  it("a row read with $select carries the version; what is saved decides whether it is checked", async () => {
    const { controller, table, version } = await setup();
    const read = async (query: string) => ((await controller.query(query)) as any[])[0];
    expect(await read("?$select=score&id=1")).toEqual({ id: 1, score: 0, version: 0 });
    expect(((await controller.pages("?$select=score&id=1")) as any).data[0].version).toBe(0);
    expect(await controller.getOne("1", "?$select=score")).toEqual({ id: 1, score: 0, version: 0 });
    // an exclusion that names it is followed, a mixed map stays a 400
    expect(await read("?$select=-version,-title,-status&id=1")).toEqual({ id: 1, score: 0 });
    // table calls select what they name
    expect(await table.findOne({ filter: { id: 1 }, controls: { $select: ["score"] } })).toEqual({
      score: 0,
    });
    // somebody else edits the row: the background update still goes through, unchecked
    await controller.update({ id: 1, title: "x" });
    expect(((await controller.update({ id: 1, score: 5 })) as any).matchedCount).toBe(1);
    expect(await version(1)).toBe(1);
    // the row as it was read is checked
    await expect(controller.update({ id: 1, score: 6, version: 0 })).rejects.toMatchObject({
      body: { statusCode: 409 },
    });
  });

  it("a version the caller may not see is not added, a mixed $select stays refused", async () => {
    const { table } = await setup();
    class Hidden extends AsDbController {
      protected override hasField(path: string): boolean {
        return path !== "version" && super.hasField(path);
      }
    }
    const hidden = new Hidden(createMockApp(), table as any);
    expect(((await hidden.query("?$select=score&id=1")) as any[])[0]).toEqual({ id: 1, score: 0 });
    class Dropped extends AsDbController {
      protected override transformProjection(projection?: any): any {
        return projection?.filter((field: string) => field !== "version");
      }
    }
    const dropped = new Dropped(createMockApp(), table as any);
    expect(((await dropped.query("?$select=score&id=1")) as any[])[0]).toEqual({ id: 1, score: 0 });
    const plain = new AsDbController(createMockApp(), table as any);
    expect(await plain.query("?$select=score,-version")).toMatchObject({
      body: { statusCode: 400 },
    });
  });

  it("PATCH {id, title} bumps", async () => {
    const { controller, version } = await setup();
    await controller.update({ id: 1, title: "x" });
    expect(await version(1)).toBe(1);
  });

  it("bulk PATCH bumps only the non-exempt row", async () => {
    const { controller, version } = await setup();
    await controller.update([
      { id: 1, score: 1 },
      { id: 2, title: "x" },
    ]);
    expect(await version(1)).toBe(0);
    expect(await version(2)).toBe(1);
  });

  it("PUT (replace) bumps", async () => {
    const { controller, version } = await setup();
    await controller.replace({ id: 1, title: "a", status: "open", score: 3 });
    expect(await version(1)).toBe(1);
  });
});
