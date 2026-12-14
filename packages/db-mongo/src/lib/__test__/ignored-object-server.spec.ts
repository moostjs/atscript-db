import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import type { Db, MongoClient } from "mongodb";
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// An ignored object-typed field on MongoDB (mongodb-memory-server) is one
// value with no column below it. A stored snapshot that lists paths below one
// (`extra.code`, `meta.cache.hits`) re-syncs without a drop: a value stored
// under an ignored field nested in a stored object survives.

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let fx: Record<string, any>;

/** A path below an ignored field, as a stored snapshot may list it. */
const subfield = (physicalName: string, designType: string) => ({
  physicalName,
  designType,
  optional: false,
  isPrimaryKey: false,
  storage: "column",
});

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/ignored-object.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("ignored_object");
  space = new DbSpace(() => new MongoAdapter(db, client));
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

describe("MongoDB: ignored object fields are not columns", () => {
  it("a stored snapshot listing paths below them plans no drop and changes no row", async () => {
    const sync = new SchemaSync(space);
    expect((await sync.run([fx.IoNote])).status).toBe("synced");
    await space
      .getTable(fx.IoNote)
      .insertOne({ id: 1, extra: { code: "x" }, meta: { label: "a", cache: { hits: 3 } } });

    const control = db.collection("__atscript_control");
    const raw = db.collection("io_notes");
    const current = (await control.findOne({ _id: "table_snapshot:io_notes" } as never)) as any;
    const snapshot = JSON.parse(current.value);
    expect(snapshot.fields.map((f: any) => f.physicalName)).toEqual([
      "_id",
      "id",
      "meta",
      "meta.label",
    ]);
    const legacy = {
      ...snapshot,
      fields: [
        ...snapshot.fields,
        subfield("extra.code", "string"),
        subfield("meta.cache.hits", "number"),
      ].toSorted((a: any, b: any) => a.physicalName.localeCompare(b.physicalName)),
    };
    await control.updateOne({ _id: "table_snapshot:io_notes" } as never, {
      $set: { value: JSON.stringify(legacy) },
    });
    await control.updateOne({ _id: "schema_version" } as never, { $set: { value: "stale" } });
    const rows = () => raw.find({}, { projection: { _id: 0 } }).toArray();
    const before = await rows();
    expect(before).toEqual([{ id: 1, meta: { label: "a", cache: { hits: 3 } } }]);

    const notes = (await sync.plan([fx.IoNote])).entries.find((e) => e.name === "io_notes")!;
    expect(notes.columnsToAdd).toEqual([]);
    expect(notes.columnsToDrop).toEqual([]);
    expect(notes.destructive).toBe(false);

    expect((await sync.run([fx.IoNote])).status).toBe("synced");
    expect(await rows()).toEqual(before);
    const after = (await control.findOne({ _id: "table_snapshot:io_notes" } as never)) as any;
    expect(after.value).toBe(current.value);
  });
});
