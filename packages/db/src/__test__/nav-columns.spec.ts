import { describe, it, expect, beforeAll } from "vite-plus/test";

import { DbSpace } from "../index";
import { computeTableSnapshot, snapshotToExistingColumns } from "../sync";

import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

// A navigation property (`@db.rel.to` / `.from` / `.via`) is never a column
// of the table that declares it. Since 0.1.198 the table's flatten stops at
// it: the nav field is listed (an `ignored` descriptor on document storage),
// its subfields not at all — they are the target table's. A document
// adapter's snapshot stored until 0.1.197 lists the subfields; reading it as
// existing columns leaves them out.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/test-relations.as");
});

/** A nav subfield as a snapshot stored until 0.1.197 lists it. */
const subfield = (physicalName: string) => ({
  physicalName,
  designType: "string",
  optional: false,
  isPrimaryKey: false,
  storage: "column" as const,
});

const navPaths = (paths: string[]) =>
  paths.filter((p) => p === "author" || p === "comments" || /^(author|comments)\./.test(p));

describe("nav properties are not columns", () => {
  it("document storage: nav fields are ignored descriptors, their subfields are not listed", () => {
    const space = new DbSpace(() => new NestedMockAdapter());
    const table = space.getTable(fx.Post);
    const under = table.fieldDescriptors.filter((fd) => navPaths([fd.path]).length > 0);
    expect(under.map((fd) => fd.path)).toEqual(["author", "comments"]);
    expect(under.every((fd) => fd.ignored)).toBe(true);
    expect(navPaths([...table.flatMap.keys()])).toEqual(["author", "comments"]);
    expect([...table.ignoredFields].filter((p) => p.includes("."))).toEqual([]);
    expect(navPaths(table.columnDescriptors.map((fd) => fd.path))).toEqual([]);
    expect(navPaths(table.storedDescriptors.map((fd) => fd.path))).toEqual([]);
    expect(navPaths(computeTableSnapshot(table).fields.map((f) => f.physicalName))).toEqual([]);
  });

  it("relational storage is unchanged: no nav descriptor reaches the columns or the snapshot", () => {
    const space = new DbSpace(() => new MockAdapter());
    const table = space.getTable(fx.Post);
    expect(navPaths(table.columnDescriptors.map((fd) => fd.path))).toEqual([]);
    expect(navPaths(computeTableSnapshot(table).fields.map((f) => f.physicalName))).toEqual([]);
    expect(table.columnDescriptors.map((fd) => fd.physicalName)).toEqual([
      "id",
      "title",
      "status",
      "createdAt",
      "authorId",
    ]);
  });

  it("snapshotToExistingColumns(snapshot, readable) drops the nav subfields a 0.1.197 snapshot lists", () => {
    const space = new DbSpace(() => new NestedMockAdapter());
    const table = space.getTable(fx.Post);
    const current = computeTableSnapshot(table);
    const legacy = {
      ...current,
      fields: [
        ...current.fields,
        subfield("author.id"),
        subfield("author.name"),
        subfield("comments.id"),
      ],
    };
    expect(snapshotToExistingColumns(legacy).map((c) => c.name)).toEqual(
      expect.arrayContaining(["author.name", "comments.id"]),
    );
    expect(snapshotToExistingColumns(legacy, table).map((c) => c.name)).toEqual(
      table.columnDescriptors.map((fd) => fd.physicalName).toSorted(),
    );
  });
});
