/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { createAdapter as createMemory } from "@atscript/db-memory";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import { getMoostInfact, Inherit } from "moost";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { AsDbController } from "../as-db.controller";
import { TableController } from "../decorators";
import { bootHttp, prepareFixtures } from "./test-utils";

// WHY: what a `$with` sub-query may name follows the rules of the read around it,
// whatever the engine and whatever rows there are.
let fx: Record<string, any>;
const spaces = { sqlite: () => createSqlite(":memory:"), memory: () => createMemory() };
let seq = 0;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/with-operands.as");
});

async function boot(space: keyof typeof spaces) {
  getMoostInfact()._cleanup();
  const authors = spaces[space]().getTable(fx.WoAuthor) as any;
  await authors.ensureTable();
  await authors.insertOne({ id: 1, name: "a", address: { city: "Rome", street: "x" } });
  await authors.insertOne({ id: 2, name: "b", mentorId: 1, profile: { site: "s" } });
  const prefix = `wo${++seq}`;
  @TableController(authors, prefix)
  @Inherit()
  class Authors extends AsDbController<any> {}
  const http = await bootHttp(Authors);
  return (query: string) => http("GET", `/${prefix}/query?${query}`);
}

for (const space of ["sqlite", "memory"] as const) {
  describe(space, () => {
    it.each([
      ["mentor(address='Rome')", "mentor.address"],
      ["mentor(address!='Rome')", "mentor.address"],
      ["mentor(name='a'^address{'Rome'})", "mentor.address"],
      ["mentor($sort=address)", "mentor.address"],
      ["pupils($sort=-address&$limit=1)", "pupils.address"],
      ["pupils($with=mentor(address='Rome'))", "pupils.mentor.address"],
    ])("a nested object as an operand: $with=%s", async (relation, path) => {
      const get = await boot(space);
      for (const rows of ["id=-1&", ""]) {
        const { status, body } = await get(`${rows}$with=${relation}`);
        expect(status, JSON.stringify(body)).toBe(400);
        expect(body.errors).toMatchObject([{ path, code: "FIELD_NESTED_OBJECT" }]);
      }
    });

    it("a leaf and a null test of a nested object stay operands", async () => {
      const get = await boot(space);
      const mentors = async (relation: string) => {
        const { status, body } = await get(`id=2&$with=mentor(${relation})`);
        expect(status, JSON.stringify(body)).toBe(200);
        return body[0].mentor?.id ?? null;
      };
      expect(await mentors("address.city='Rome'&$sort=address.city")).toBe(1);
      expect(await mentors("address=null")).toBeNull();
      expect(await mentors("address!=null")).toBe(1);
    });

    // WHY: whether the key could be excluded depended on the rows found.
    it("the join key excluded alone is left out of the related row", async () => {
      const get = await boot(space);
      for (const rows of ["id=-1&", "id=2&"]) {
        const { status, body } = await get(`${rows}$with=mentor($select=-id)`);
        expect(status, JSON.stringify(body)).toBe(200);
        for (const row of body) {
          expect(row.mentor).toMatchObject({ name: "a", address: { city: "Rome" } });
          expect(row.mentor).not.toHaveProperty("id");
        }
      }
      const { status, body } = await get("id=1&$with=pupils($select=-mentorId)");
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body[0].pupils).toMatchObject([{ id: 2, name: "b" }]);
      expect(body[0].pupils[0]).not.toHaveProperty("mentorId");
    });

    it("an object excluded with a field of its own is excluded", async () => {
      const get = await boot(space);
      const { status, body } = await get("id=2&$with=mentor($select=-address,-address.city)");
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body[0].mentor).toMatchObject({ id: 1, name: "a" });
      expect(body[0].mentor).not.toHaveProperty("address");
    });
  });
}
