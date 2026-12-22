/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { createAdapter as createMemory } from "@atscript/db-memory";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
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
  fx = await import("./fixtures/with-checks.as");
});

async function boot(space: keyof typeof spaces) {
  getMoostInfact()._cleanup();
  const db = spaces[space]();
  const [authors, books, tags, links] = [fx.WcAuthor, fx.WcBook, fx.WcTag, fx.WcLink].map(
    (type) => db.getTable(type) as any,
  );
  for (const table of [authors, books, tags, links]) await table.ensureTable();
  await authors.insertOne({ id: 1, name: "a" });
  await authors.insertOne({ id: 2, name: "b", mentorId: 1 });
  await books.insertMany([
    { id: 1, stock: 1, authorId: 1 },
    { id: 2, stock: 5, authorId: 1 },
    { id: 3, stock: 7, authorId: 2 },
  ]);
  await tags.insertOne({ id: 1, label: "x" });
  await links.insertOne({ id: 1, bookId: 1, tagId: 1 });
  const prefix = `wc${++seq}`;
  @TableController(authors, prefix)
  @Inherit()
  class Authors extends AsDbController<any> {}
  const http = await bootHttp(Authors);
  return (query: string) => http("GET", `/${prefix}/query?${query}`);
}

for (const space of ["sqlite", "memory"] as const) {
  describe(space, () => {
    it("a list of values in a $with filter", async () => {
      const get = await boot(space);
      const stocks = async (filter: string) => {
        const { status, body } = await get(`id=1&$with=books(${filter}&$sort=stock)`);
        expect(status, JSON.stringify(body)).toBe(200);
        return (body as any)[0].books.map((b: { stock: number }) => b.stock);
      };
      expect(await stocks("stock{1,7}")).toEqual([1]);
      expect(await stocks("stock!{1,7}")).toEqual([5]);
    });

    // WHY: the related table was checked only when there was something to read
    // from it, so one and the same query was a 200 or a 400 depending on the data.
    it("a wrong $with is refused whatever rows are found", async () => {
      const get = await boot(space);
      const wrong = [
        "mentor($select=-id)",
        "mentor($sort=prefs)",
        "mentor(id>'x')",
        "books($select=-authorId)",
        "books(author=1)",
        "books($with=tags($select=-id))",
        "books($with=tags(id='x'))",
        "books($with=author($sort=prefs))",
        "mentor($with=mentor($with=mentor($sort=prefs)))",
      ];
      for (const relation of wrong) {
        // (no row, a row without a mentor, a row with one, all of them)
        const bodies = [];
        for (const rows of ["id=-1&", "id=1&", "id=2&", ""]) {
          const { status, body } = await get(`${rows}$with=${relation}`);
          expect(status, `${rows}$with=${relation} ${JSON.stringify(body)}`).toBe(400);
          bodies.push(body);
        }
        expect(new Set(bodies.map((b) => JSON.stringify(b))).size, relation).toBe(1);
      }
    });

    it("a right $with over no rows, and over rows without related ones, is no error", async () => {
      const get = await boot(space);
      const deep = "$with=mentor($with=mentor),books($with=tags(label='x'&$sort=label&$limit=1))";
      expect(await get(`id=-1&${deep}`)).toMatchObject({ status: 200, body: [] });
      const { status, body } = await get(`id=1&${deep}`);
      expect(status).toBe(200);
      expect(body).toMatchObject([
        {
          id: 1,
          mentor: null,
          books: [
            { id: 1, tags: [{ id: 1 }] },
            { id: 2, tags: [] },
          ],
        },
      ]);
    });
  });
}
