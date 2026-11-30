import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Db, MongoClient } from "mongodb";
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// Thin views on MongoDB (mongodb-memory-server), since 0.1.205: the relations
// a view inherits from its entry (`extends`) load natively (`$lookup`) — a
// `@db.rel.from` / `@db.rel.via` foreign key names the ENTRY table, so the
// view looks it up under its entry's name (`relationTableName`).

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-extends.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("view_extends");
  space = new DbSpace(() => new MongoAdapter(db, client));

  const result = await new SchemaSync(space).run(
    [fx.MxCustomer, fx.MxTask, fx.MxNote, fx.MxTag, fx.MxTaskTag, fx.MxTaskRow],
    { force: true },
  );
  expect(result.status).toBe("synced");

  await space.getTable(fx.MxCustomer).insertMany([{ id: 7, name: "Ann" }] as never);
  await space.getTable(fx.MxTask).insertMany([
    { id: 1, title: "a", customerId: 7 },
    { id: 2, title: "b", customerId: 7 },
  ] as never);
  await space.getTable(fx.MxNote).insertMany([
    { id: 1, taskId: 1, body: "x" },
    { id: 2, taskId: 1, body: "y" },
    { id: 3, taskId: 2, body: "z" },
  ] as never);
  await space.getTable(fx.MxTag).insertMany([{ id: 5, label: "red" }] as never);
  await space.getTable(fx.MxTaskTag).insertMany([{ id: 1, taskId: 1, tagId: 5 }] as never);
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

const rel = (name: string) => ({ name, filter: {}, controls: {} });
const bodies = (row: any) => row.notes.map((n: any) => n.body).toSorted();

describe("MongoDB thin views — native $with", () => {
  it("from / via / to relations a view inherits load under its entry table's name", async () => {
    const view = space.getView(fx.MxTaskRow);
    expect(view.relationTableName).toBe("mx_tasks");
    const rows = (await view.findMany({
      filter: {},
      controls: { $sort: { id: 1 }, $with: [rel("notes"), rel("tags"), rel("customer")] },
    } as never)) as any[];
    expect(rows.map((r) => r.id)).toEqual([1, 2]);
    expect(bodies(rows[0])).toEqual(["x", "y"]);
    expect(bodies(rows[1])).toEqual(["z"]);
    expect(rows[0].tags.map((t: any) => t.label)).toEqual(["red"]);
    expect(rows[1].tags).toEqual([]);
    expect(rows[0].customer).toMatchObject({ id: 7, name: "Ann" });
  });
});
