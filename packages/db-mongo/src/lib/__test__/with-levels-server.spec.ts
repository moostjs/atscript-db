import { randomBytes } from "node:crypto";
import { DbSpace } from "@atscript/db";
import type { Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { MongoAdapter } from "../mongo-adapter";
import { prepareFixtures } from "./test-utils";

// The sub-queries of `$with` on MongoDB (mongodb-memory-server) answer like
// the same query at the top level: the keys a deeper level joins by, an
// exclusion `$select`, and the collation of the related table's fields.

let server: any;
let client: MongoClient;
let db: Db;
let space: DbSpace;
let fx: Record<string, any>;

type Row = Record<string, any>;
const T = (name: string) => space.getTable(fx[name] as never) as any;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/with-levels.as");
  const { MongoMemoryServer } = await import("mongodb-memory-server-core");
  const { MongoClient: MC } = await import("mongodb");
  server = await MongoMemoryServer.create();
  client = new MC(server.getUri());
  await client.connect();
  db = client.db("with_levels");
  space = new DbSpace(() => new MongoAdapter(db, client), {
    encryption: { defaultKeyId: "k", keys: { k: randomBytes(32) } },
  });
  await T("WlAuthor").insertOne({
    id: 1,
    name: "Ann",
    address: { city: "c1", street: "s1" },
    profile: { site: "x" },
    card: { number: "n", until: "2030" },
  });
  await T("WlAuthor").insertOne({ id: 2, name: "Bob", mentorId: 1 });
  await T("WlBook").insertMany([
    { id: "b1", title: "T1", authorId: 1, editorId: 2 },
    { id: "b2", title: "T2", authorId: 1 },
  ]);
  await T("WlTag").insertMany([
    { code: "t1", label: "Red", kind: "Hue" },
    { code: "T1", label: "blue" },
    { code: "t2", label: "RED" },
  ]);
  await T("WlBookTag").insertMany([
    { id: 1, bookId: "b1", tagCode: "t1", note: "MAIN" },
    { id: 2, bookId: "b1", tagCode: "T1" },
    { id: 3, bookId: "b2", tagCode: "t2", note: "main" },
  ]);
  await T("WlPet").insertOne({ name: "p", ownerId: 1 });
}, 60_000);

afterAll(async () => {
  if (client) await client.close();
  if (server) await server.stop();
});

const sub = (name: string, controls: object = {}, filter?: object) => ({
  name,
  controls,
  ...(filter ? { filter } : {}),
});
const byId = async (table: string, id: unknown, rel: object, controls: object = {}): Promise<Row> =>
  (await T(table).findOne({ filter: { id }, controls: { ...controls, $with: [rel] } })) as Row;
const mentorWith = async (controls: object, filter?: object) =>
  (await byId("WlAuthor", 2, sub("mentor", controls, filter))).mentor as Row;
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: any) => ({ code: e.code, errors: e.errors }),
  );

describe("a deeper $with below a $select that leaves out its keys", () => {
  it("VIA: the primary key is read and taken off again", async () => {
    const author = await byId(
      "WlAuthor",
      1,
      sub("books", { $select: ["title"], $sort: { title: 1 }, $with: [sub("tags")] }),
    );
    expect(author.books.map((b: Row) => [b.title, b.tags.map((t: Row) => t.code)])).toEqual([
      ["T1", ["t1", "T1"]],
      ["T2", ["t2"]],
    ]);
    // (the key the books themselves are joined by stays, as on every adapter)
    expect(Object.keys(author.books[0]).toSorted()).toEqual(["authorId", "tags", "title"]);
  });

  it("TO: the foreign key too, in the exclusion form", async () => {
    const author = await byId(
      "WlAuthor",
      1,
      sub("books", {
        $select: { id: 0, editorId: 0 },
        $sort: { title: 1 },
        $with: [sub("editor", { $select: ["name"] })],
      }),
    );
    expect(author.books[0]).toMatchObject({ title: "T1", editor: { name: "Bob" } });
    expect(author.books[0]).not.toHaveProperty("id");
    expect(author.books[0]).not.toHaveProperty("editorId");
    expect(author.books[1].editor).toBeNull();
  });

  it("three levels, and through a table without a key", async () => {
    const author = await byId(
      "WlAuthor",
      1,
      sub("pets", {
        $select: ["name"],
        $with: [
          sub("owner", {
            $select: ["name"],
            $with: [sub("books", { $select: ["title"], $with: [sub("tags", {}, { code: "t2" })] })],
          }),
        ],
      }),
    );
    const { owner } = author.pets[0];
    expect(owner.name).toBe("Ann");
    expect(owner.books.map((b: Row) => [b.title, b.tags.length])).toEqual([
      ["T1", 0],
      ["T2", 1],
    ]);
  });

  it("a level without rows is still checked", async () => {
    const error = await refusal(
      byId("WlBook", "b2", sub("editor", { $with: [sub("books", {}, { nope: 1 })] })),
    );
    expect(error?.code).toBe("INVALID_QUERY");
  });
});

describe("an exclusion $select inside $with", () => {
  it("an excluded object with one of its fields is the object excluded", async () => {
    for (const path of ["address", "profile"]) {
      const leaf = path === "address" ? "address.city" : "profile.site";
      const mentor = await mentorWith({ $select: { [path]: 0, [leaf]: 0 } });
      expect(mentor).not.toHaveProperty(path);
      expect(mentor).toMatchObject({ id: 1, name: "Ann" });
    }
  });

  it("an object without any field left is absent, at every level", async () => {
    const all = { "address.city": 0, "address.street": 0, "profile.site": 0 };
    const top = await T("WlAuthor").findOne({ filter: { id: 1 }, controls: { $select: all } });
    for (const row of [await mentorWith({ $select: all }), top]) {
      expect(row).not.toHaveProperty("address");
      expect(row).not.toHaveProperty("profile");
      expect(row).toHaveProperty("card");
    }
    expect((await mentorWith({ $select: { "address.city": 0 } })).address).toEqual({
      street: "s1",
    });
  });

  it("a value that may hold more than the excluded fields stays", async () => {
    await T("WlOpen").insertMany([
      { id: 1, either: "text", outer: { inner: { x: "x", more: "m" }, c: "c" } },
      { id: 2, either: { z: "z" }, items: [{ p: "p", q: "q" }] },
    ]);
    const $select = {
      "either.z": 0,
      "outer.inner.x": 0,
      "outer.c": 0,
      "items.p": 0,
      "items.q": 0,
    };
    expect(
      await T("WlOpen").findMany({ filter: {}, controls: { $select, $sort: { id: 1 } } }),
    ).toEqual([
      expect.objectContaining({ id: 1, either: "text", outer: { inner: { more: "m" } } }),
      expect.objectContaining({ id: 2, either: {}, items: [{}] }),
    ]);
  });

  it("part of an encrypted object excluded: the object is one value and goes whole", async () => {
    const mentor = await mentorWith({ $select: { "card.until": 0 } });
    expect(mentor).not.toHaveProperty("card");
    expect(mentor).toMatchObject({ id: 1, name: "Ann", profile: { site: "x" } });
  });

  it("every field excluded is refused, with and without rows", async () => {
    const every = {
      _id: 0,
      id: 0,
      name: 0,
      "address.city": 0,
      "address.street": 0,
      profile: 0,
      "profile.site": 0,
      card: 0,
      mentorId: 0,
    };
    const expected = {
      code: "INVALID_QUERY",
      errors: [expect.objectContaining({ path: "$select", message: "it excludes every field" })],
    };
    expect(
      await refusal(T("WlAuthor").findMany({ filter: {}, controls: { $select: every } })),
    ).toEqual(expected);
    for (const id of [2, 1, -1]) {
      const read = T("WlAuthor").findMany({
        filter: { id },
        controls: { $with: [sub("mentor", { $select: every })] },
      });
      expect(await refusal(read)).toEqual(expected);
    }
  });

  it("the key the relation is joined by is left out like any field, whatever rows there are", async () => {
    const mentor = await mentorWith({ $select: { id: 0 } });
    expect(mentor).toMatchObject({ name: "Ann" });
    expect(mentor).not.toHaveProperty("id");
    const { books } = await byId("WlAuthor", 1, sub("books", { $select: { authorId: 0 } }));
    expect(books).toHaveLength(2);
    expect(books[0]).not.toHaveProperty("authorId");
    expect(books[0]).toHaveProperty("id");
    expect(await byId("WlAuthor", -1, sub("mentor", { $select: { id: 0 } }))).toBeNull();
  });
});

describe("a join key flagged 0 next to an inclusion", () => {
  it("is read for the join and not in the rows: FROM, TO, VIA, native and by separate reads", async () => {
    const keys = (rows: Row[]) => rows.map((row) => Object.keys(row).toSorted());
    const { books } = await byId(
      "WlAuthor",
      1,
      sub("books", {
        $select: { title: 1, authorId: 0 },
        $sort: { title: 1 },
        $with: [
          sub("author", { $select: { name: 1, id: 0 } }),
          sub("tags", { $select: { kind: 1, code: 0 }, $sort: { code: 1 } }),
        ],
      }),
    );
    expect(books).toEqual([
      { title: "T1", author: { name: "Ann" }, tags: expect.any(Array) },
      { title: "T2", author: { name: "Ann" }, tags: expect.any(Array) },
    ]);
    expect(books[0].tags).toHaveLength(2);
    expect(keys(books[0].tags).flat()).not.toContain("code");
    // a collated filter: the relation is read by separate finds
    const book = await byId(
      "WlBook",
      "b1",
      sub("tags", { $select: { kind: 1, code: 0 } }, { label: "red" }),
    );
    expect(book.tags).toHaveLength(1);
    expect(book.tags[0]).toMatchObject({ kind: "Hue" });
    expect(book.tags[0]).not.toHaveProperty("code");
  });
});

describe("@db.column.collate in a $with filter", () => {
  const tagsOf = async (filter: object, controls: object = {}) =>
    (await byId("WlBook", "b1", sub("tags", controls, filter))).tags.map((t: Row) => t.code);

  it("compares like the same filter at the top level", async () => {
    for (const filter of [
      { label: "RED" },
      { label: { $in: ["RED"] } },
      { label: { $ne: "RED" } },
      { label: { $gt: "BLUE" } },
      { label: { $lte: "BLUE" } },
    ]) {
      const top = await T("WlTag").findMany({
        filter: { $and: [{ code: { $regex: "^t1$" } }, filter] },
        controls: {},
      });
      const other = await T("WlTag").findMany({
        filter: { $and: [{ code: { $regex: "^T1$" } }, filter] },
        controls: {},
      });
      expect([JSON.stringify(filter), await tagsOf(filter)]).toEqual([
        JSON.stringify(filter),
        [...top, ...other].map((t: Row) => t.code),
      ]);
    }
  });

  it("keys that differ in case stay apart", async () => {
    expect(await tagsOf({ label: "BLUE" })).toEqual(["T1"]);
    expect(await tagsOf({ label: "red" })).toEqual(["t1"]);
  });

  it("pages, projects and nests like every other sub-query", async () => {
    expect(await tagsOf({ label: { $gt: "A" } }, { $sort: { label: 1 }, $limit: 1 })).toEqual([
      "T1",
    ]);
    const author = await byId(
      "WlAuthor",
      1,
      sub("books", {
        $select: ["title"],
        $with: [sub("tags", { $select: ["kind"] }, { label: "RED" })],
      }),
    );
    expect(author.books.map((b: Row) => b.tags.map((t: Row) => t.kind ?? null))).toEqual([
      ["Hue"],
      [null],
    ]);
  });

  it("the condition of @db.rel.filter on a junction's field too", async () => {
    const tag = (await T("WlTag").findOne({
      filter: { code: "t1" },
      controls: { $with: [sub("mainBooks")] },
    })) as Row;
    expect(tag.mainBooks.map((b: Row) => b.id)).toEqual(["b1"]);
  });

  it("$sort orders byte-wise, at the top level and inside $with", async () => {
    const top = await T("WlTag").findMany({ filter: {}, controls: { $sort: { label: 1 } } });
    expect(top.map((t: Row) => t.label)).toEqual(["RED", "Red", "blue"]);
    const { tags } = await byId("WlBook", "b1", sub("tags", { $sort: { label: 1 } }));
    expect(tags.map((t: Row) => t.label)).toEqual(["Red", "blue"]);
  });
});
