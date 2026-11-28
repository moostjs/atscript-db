import { SchemaSync } from "@atscript/db/sync";
import { describe, it, expect, beforeAll } from "vite-plus/test";

import { createTestSpace, prepareFixtures } from "./test-utils";

// Since 0.1.198 a table's flatten stops at its navigation properties: a
// document adapter's snapshot no longer lists the nav subfields. A snapshot
// stored until 0.1.197 lists them — its one re-sync adds, drops and rewrites
// nothing.

let fx: Record<string, any>;

/** A nav subfield as a snapshot stored until 0.1.197 lists it. */
const subfield = (physicalName: string, designType: string) => ({
  physicalName,
  designType,
  optional: false,
  isPrimaryKey: false,
  storage: "column",
});

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/nav-resync.as");
});

describe("MemoryAdapter — a snapshot stored until 0.1.197 with nav subfields", () => {
  it("re-syncs once and changes nothing", async () => {
    const space = createTestSpace();
    const inventory = [fx.NrAuthor, fx.NrPost];
    const sync = new SchemaSync(space);
    expect((await sync.run(inventory)).status).toBe("synced");
    await space.getTable(fx.NrAuthor).insertOne({ id: 1, name: "Ann" });
    await space.getTable(fx.NrPost).insertOne({ id: 10, title: "Hello", authorId: 1 });

    const control = space.getTable(fx.NrControl) as any;
    const stored = await control.findById("table_snapshot:nr_posts");
    const snapshot = JSON.parse(stored.value);
    expect(snapshot.fields.map((f: any) => f.physicalName)).toEqual(["authorId", "id", "title"]);
    const legacy = {
      ...snapshot,
      fields: [
        ...snapshot.fields,
        subfield("author.id", "number"),
        subfield("author.name", "string"),
      ].toSorted((a: any, b: any) => a.physicalName.localeCompare(b.physicalName)),
    };
    await control.updateOne({ _id: "table_snapshot:nr_posts", value: JSON.stringify(legacy) });
    await control.updateOne({ _id: "schema_version", value: "0.1.197" });

    const posts = (await sync.plan(inventory)).entries.find((e) => e.name === "nr_posts")!;
    expect(posts.columnsToAdd).toEqual([]);
    expect(posts.columnsToDrop).toEqual([]);
    expect(posts.destructive).toBe(false);

    expect((await sync.run(inventory)).status).toBe("synced");
    expect(await space.getTable(fx.NrPost).findMany({ filter: {}, controls: {} })).toEqual([
      { id: 10, title: "Hello", authorId: 1 },
    ]);
    expect((await control.findById("table_snapshot:nr_posts")).value).toBe(stored.value);
    expect((await sync.plan(inventory)).entries.map((e) => e.status)).toEqual([
      "in-sync",
      "in-sync",
    ]);
  });
});
