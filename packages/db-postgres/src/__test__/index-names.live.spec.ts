import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { PgDriver } from "../pg-driver";
import { PostgresAdapter } from "../postgres-adapter";
import { dropPgDatabase, pgAdmin, pgReachable, recreatePgDatabase } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// Server-gated, like every live suite (see `live-server.ts`): what the index
// pass reads back from the catalog, and the identity sequences.

const DB = "index_names";

const reachable = await pgReachable();

let fx: Record<string, any>;
let driver: PgDriver;
let pgvector = false;

/** The table of `type` on a space of its own: a process that knows nothing yet. */
const fresh = (type: unknown) =>
  new DbSpace(() => new PostgresAdapter(driver)).getTable(type as never) as any;

async function sync(type: unknown) {
  const table = fresh(type);
  await table.ensureTable();
  return table.dbAdapter.syncIndexes();
}

const indexes = async (table: string) => {
  const rows = await driver.all<{ name: string; def: string }>(
    "SELECT indexname AS name, indexdef AS def FROM pg_indexes WHERE tablename = $1 AND indexname LIKE 'atscript%' ORDER BY 1",
    [table],
  );
  return rows;
};
const names = async (table: string) => (await indexes(table)).map((i) => i.name);

describe.skipIf(!reachable)("[postgres live] index names and identity sequences", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/index-names.as");
    driver = new PgDriver({ connectionString: await recreatePgDatabase(DB) });
    pgvector = await pgAdmin("CREATE EXTENSION IF NOT EXISTS vector", { database: DB });
  });

  afterAll(async () => {
    await driver?.close();
    await dropPgDatabase(DB);
  });

  it("two tables with one index name both get it; a second sync changes nothing", async () => {
    await sync(fx.InUserA);
    await sync(fx.InUserB);
    expect(await names("users_b")).toEqual(["atscript__unique__users_b__email"]);
    expect(await names("users_a")).toHaveLength(3);
    expect(await sync(fx.InUserA)).toEqual([]);
    expect(await sync(fx.InUserB)).toEqual([]);
  });

  it("a sort direction that differs rebuilds the index", async () => {
    await driver.exec('DROP INDEX "atscript__plain__users_a__city"');
    await driver.exec('CREATE INDEX "atscript__plain__users_a__city" ON "users_a" ("city" ASC)');
    expect(await sync(fx.InUserA)).toEqual([
      { name: "atscript__plain__users_a__city", action: "rebuild" },
    ]);
    const city = (await indexes("users_a")).find((i) => i.name.endsWith("__city"))!;
    expect(city.def).toContain("(city DESC)");
    expect(await sync(fx.InUserA)).toEqual([]);
  });

  it("a changed metric rebuilds the HNSW index, an unchanged one stays", async (ctx) => {
    if (!pgvector) ctx.skip();
    const name = "atscript__vec__in_docs__emb";
    await sync(fx.InDoc);
    expect(await sync(fx.InDoc)).toEqual([]);
    expect(await sync(fx.InDocMetric)).toEqual([{ name, action: "rebuild" }]);
    expect((await indexes("in_docs")).find((i) => i.name === name)!.def).toContain("vector_l2_ops");
    expect(await sync(fx.InDocMetric)).toEqual([]);
  });

  it("identity sequences of a quoted, schema-qualified table only move forward", async () => {
    const table = fresh(fx.InOrderItem);
    await table.ensureTable();
    const reset = () => table.dbAdapter.afterSyncTable();
    const next = async () => (await table.insertOne({ name: "a" })).insertedId;
    await reset(); // an empty table keeps its start value
    expect(await next()).toBe(1);
    await table.insertOne({ itemId: 10, name: "b" });
    await reset();
    expect(await next()).toBe(11);
    // the id of a deleted row is not given again, by a recreated table neither
    await table.deleteOne(11);
    await reset();
    expect(await next()).toBe(12);
    await table.deleteOne(12);
    await table.dbAdapter.recreateTable();
    expect(await next()).toBe(13);
  });

  it("indexes keep serving a foreign key: named without the table, a renamed table, a recreate", async () => {
    const run = (types: unknown[], opts = {}) =>
      new SchemaSync(new DbSpace(() => new PostgresAdapter(driver))).run(types as never, opts);
    const enforced = (type: unknown, id: number) =>
      expect(fresh(type).insertOne({ id, userEmail: "nobody" })).rejects.toMatchObject({
        code: "FK_VIOLATION",
      });
    const own = [fx.InUserB, fx.InMember];
    const renamed = [fx.InUserC, fx.InMemberC];
    expect((await run(own)).status).toBe("synced");
    await fresh(fx.InUserB).insertOne({ id: 1, email: "a@x" });
    await fresh(fx.InMember).insertOne({ id: 1, userEmail: "a@x" });

    await driver.exec(
      'ALTER INDEX "atscript__unique__users_b__email" RENAME TO "atscript__unique__email"',
    );
    const upgraded = await run(own, { force: true });
    expect(upgraded.entries.flatMap((e) => [...e.errors, ...e.indexChanges])).toEqual([
      { name: "atscript__unique__users_b__email", action: "rename" },
    ]);
    expect(await names("users_b")).toEqual(["atscript__unique__users_b__email"]);
    expect((await run(own)).status).toBe("up-to-date");
    await enforced(fx.InMember, 2);

    const moved = await run(renamed);
    expect(moved.entries.flatMap((e) => e.errors)).toEqual([]);
    expect(await names("users_c")).toEqual(["atscript__unique__users_c__email"]);
    expect((await run(renamed)).status).toBe("up-to-date");
    await enforced(fx.InMemberC, 2);

    const users = fresh(fx.InUserC);
    void users.fieldDescriptors;
    await users.dbAdapter.recreateTable();
    expect(await users.dbAdapter.syncIndexes()).toEqual([]);
    await enforced(fx.InMemberC, 2);
  });
});
