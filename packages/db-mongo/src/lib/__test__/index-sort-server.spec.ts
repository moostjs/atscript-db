import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Db, MongoClient } from "mongodb";
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// A plain index field's declared direction (`@db.index.plain 'name', 'desc'`)
// is built into the MongoDB key (-1), like the SQL adapters' `DESC`: a
// mixed-direction compound sort can only use an index with matching
// directions. A changed direction rebuilds the index; an unchanged one is
// left alone on the next sync (listIndexes reports -1 back).

let server: any;
let client: MongoClient;
let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/index-sort.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

const INDEX = "atscript__plain__by_status_created";

async function keyOf(db: Db): Promise<unknown> {
  const indexes = await db.collection("index_sort_events").indexes();
  return indexes.find((i) => i.name === INDEX)?.key;
}

describe("[mongo] plain index sort direction", () => {
  it("builds a 'desc' field as -1, and a re-sync leaves the index alone", async () => {
    const db = client.db("sort_desc");
    const space = new DbSpace(() => new MongoAdapter(db, client));
    expect((await new SchemaSync(space).run([fx.EventsDesc], { force: true })).status).toBe(
      "synced",
    );
    expect(await keyOf(db)).toEqual({ status: 1, createdAt: -1 });

    const again = await new SchemaSync(space).run([fx.EventsDesc], { force: true });
    expect(again.entries.flatMap((e) => e.indexChanges ?? [])).toEqual([]);
    expect(await keyOf(db)).toEqual({ status: 1, createdAt: -1 });
  });

  it("rebuilds an index whose field direction changed", async () => {
    const db = client.db("sort_change");
    const space = new DbSpace(() => new MongoAdapter(db, client));
    await new SchemaSync(space).run([fx.EventsAsc], { force: true });
    expect(await keyOf(db)).toEqual({ status: 1, createdAt: 1 });

    await new SchemaSync(space).run([fx.EventsDesc], { force: true });
    expect(await keyOf(db)).toEqual({ status: 1, createdAt: -1 });
  });
});
