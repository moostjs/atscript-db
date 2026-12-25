import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { caught, expectInSync, expectSynced, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Rule 22 on a live SQL Server (2025 by default; 2022 with
// ATSCRIPT_MSSQL_LANE=2022): a unique field that may be empty and that a
// foreign key points at has a plain unique index (one empty value), and the
// foreign key is SQL Server's own. The index turns filtered again when no
// foreign key points at the field (the live foreign key that uses it dropped
// first; one of a table outside the model refuses that), and plain again once
// one does — refused with a clear message, the table as it was, while
// several rows leave the field empty. Each model
// version syncs in a space of its own: a space knows every table registered
// in it, and an earlier version's foreign key would still point at the field.

const DB = "atscript_r22_fk_target";
const INDEX = "atscript__unique__r22_code";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

const table = (type: unknown): any => space.getTable(type as any);

/** A fresh space over the driver, as a process with only `types` in its model has. */
function spaceOf(types: unknown[]): DbSpace {
  space = new DbSpace(() => new MssqlAdapter(driver));
  for (const type of types) void space.getTable(type as any);
  return space;
}

/** The filter of the code index (`null`: plain), `undefined` without the index. */
async function codeFilter(): Promise<string | null | undefined> {
  const row = await driver.get<{ f: string | null }>(
    `SELECT filter_definition AS "f" FROM sys.indexes WHERE object_id = OBJECT_ID(N'r22_a_targets') AND name = ?`,
    [INDEX],
  );
  return row ? row.f : undefined;
}

/** The names of the foreign keys (of any table) referencing `table`. */
async function referencing(table: string): Promise<string[]> {
  const rows = await driver.all<{ name: string }>(
    `SELECT name AS "name" FROM sys.foreign_keys WHERE referenced_object_id = OBJECT_ID(?) ORDER BY name`,
    [table],
  );
  return rows.map((r) => r.name);
}

/** The filter of the code index of `r22_e_reqs` (`null`: plain). */
async function reqFilter(): Promise<string | null | undefined> {
  const row = await driver.get<{ f: string | null }>(
    `SELECT filter_definition AS "f" FROM sys.indexes WHERE object_id = OBJECT_ID(N'r22_e_reqs') AND name = N'atscript__unique__r22_req_code'`,
  );
  return row ? row.f : undefined;
}

/** The names of the foreign keys of `r22_b_sources`. */
async function sourceFks(): Promise<string[]> {
  const rows = await driver.all<{ name: string }>(
    `SELECT name AS "name" FROM sys.foreign_keys WHERE parent_object_id = OBJECT_ID(N'r22_b_sources')`,
  );
  return rows.map((r) => r.name);
}

describe.skipIf(!reachable)(
  "[mssql live] rule 22: foreign keys to unique fields that may be empty",
  () => {
    beforeAll(async () => {
      await prepareFixtures();
      fx = await import("./fixtures/fk-target.as");
      ({ driver } = await openMssqlSpace(DB));
    });

    afterAll(async () => {
      await driver?.close();
      await dropMssqlDatabase(DB);
    });

    it("the field's index is plain: one empty value; the foreign key is enforced", async () => {
      const types = [fx.R22Target, fx.R22Source];
      expectSynced(await new SchemaSync(spaceOf(types)).run(types, { force: true }));
      await expectInSync(space, types);
      expect(await codeFilter()).toBeNull();
      expect(await sourceFks()).toEqual(["FK_r22_b_sources_targetCode"]);

      const targets = table(fx.R22Target);
      await targets.insertMany([{ id: 1, code: "a" }, { id: 2 }]);
      expect((await caught(targets.insertOne({ id: 3 }))).code).toBe("CONFLICT");
      const sources = table(fx.R22Source);
      await sources.insertMany([{ id: 1, targetCode: "a" }, { id: 2 }]);
      expect((await caught(sources.insertOne({ id: 3, targetCode: "zz" }))).code).toBe(
        "FK_VIOLATION",
      );
    });

    // WHY: the target syncs first (no foreign key orders them any more), and SQL Server neither
    // drops nor filters an index a foreign key uses (3723, 1907): its foreign key goes first.
    it("no foreign key points at it any more: filtered again, many empty values", async () => {
      const types = [fx.R22Target, fx.R22SourceFree];
      expectSynced(await new SchemaSync(spaceOf(types)).run(types, { force: true }));
      await expectInSync(space, types);
      expect(await codeFilter()).toBe("([code] IS NOT NULL)");
      expect(await sourceFks()).toEqual([]);
      await table(fx.R22Target).insertMany([{ id: 3 }, { id: 4 }]);
    });

    it("a foreign key again over several empty values: a clear error, the table as it was", async () => {
      const types = [fx.R22Target, fx.R22Source];
      const failed = await new SchemaSync(spaceOf(types)).run(types, { force: true });
      const target = failed.entries.find((e: any) => e.name === "r22_a_targets")!;
      expect(target.errors?.join("\n")).toContain(
        `Unique index "${INDEX}" of "r22_a_targets" allows only one empty value in "code", but several rows leave it empty`,
      );
      expect(await codeFilter()).toBe("([code] IS NOT NULL)");
      expect(await table(fx.R22Target).count({ filter: {} })).toBe(4);

      await driver.exec(`DELETE FROM "r22_a_targets" WHERE "id" IN (3, 4)`);
      expectSynced(await new SchemaSync(space).run(types, { force: true }));
      await expectInSync(space, types);
      expect(await codeFilter()).toBeNull();
      expect(await sourceFks()).toEqual(["FK_r22_b_sources_targetCode"]);
    });

    // WHY: the switch to a filtered index dropped every foreign key using it, also one of a
    // table outside the model — lost for good, as no later sync adds it back.
    it("a foreign key of a table outside the model: the switch is refused, naming it; nothing is dropped", async () => {
      await driver.exec(
        `CREATE TABLE "r22_ext" ("id" INT PRIMARY KEY, "code" NVARCHAR(255) NULL CONSTRAINT "FK_r22_ext_code" REFERENCES "r22_a_targets" ("code"))`,
      );
      const types = [fx.R22Target, fx.R22SourceFree];
      const failed = await new SchemaSync(spaceOf(types)).run(types, { force: true });
      const target = failed.entries.find((e: any) => e.name === "r22_a_targets")!;
      expect(target.errors?.join("\n")).toMatch(
        /Unique index "atscript__unique__r22_code" of "r22_a_targets" can't become filtered.*: foreign key "FK_r22_ext_code" of "\w+\.r22_ext" uses it\. Schema sync drops only the foreign keys of the model's tables/,
      );
      expect(await codeFilter()).toBeNull();
      expect(await referencing("r22_a_targets")).toEqual(["FK_r22_ext_code"]);
      // the source, in the model, drops its own
      expect(await sourceFks()).toEqual([]);

      await driver.exec(`DROP TABLE "r22_ext"`);
      expectSynced(await new SchemaSync(space).run(types, { force: true }));
      await expectInSync(space, types);
      expect(await codeFilter()).toBe("([code] IS NOT NULL)");
    });

    // WHY: a renamed index is created under its new name, but the old one could not be dropped
    // while the source's foreign key used it (3723): every run failed.
    it("a renamed unique index a foreign key uses: one run, then in sync", async () => {
      const before = [fx.R22Target, fx.R22Source];
      expectSynced(await new SchemaSync(spaceOf(before)).run(before, { force: true }));
      const types = [fx.R22TargetRenamed, fx.R22SourceR];
      expectSynced(await new SchemaSync(spaceOf(types)).run(types, { force: true }));
      await expectInSync(space, types);
      const indexes = await driver.all<{ name: string; f: string | null }>(
        `SELECT name AS "name", filter_definition AS "f" FROM sys.indexes WHERE object_id = OBJECT_ID(N'r22_a_targets') AND name LIKE N'atscript%'`,
      );
      expect(indexes).toEqual([{ name: "atscript__unique__r22_code2", f: null }]);
      expect(await sourceFks()).toEqual(["FK_r22_b_sources_targetCode"]);
      const sources = table(fx.R22SourceR);
      expect((await caught(sources.insertOne({ id: 9, targetCode: "zz" }))).code).toBe(
        "FK_VIOLATION",
      );
    });

    // WHY: CREATE TABLE declared the self-reference inline, before index sync created the unique
    // index it needs (1776): the table was never created.
    it("a self-reference to a unique field, optional or required, is created", async () => {
      const types = [fx.R22Cat, fx.R22CatReq];
      expectSynced(await new SchemaSync(spaceOf(types)).run(types, { force: true }));
      await expectInSync(space, types);
      expect(await referencing("r22_c_cats")).toEqual(["FK_r22_c_cats_parentSlug"]);
      expect(await referencing("r22_d_cats")).toEqual(["FK_r22_d_cats_parentSlug"]);
      for (const type of types) {
        const cats = table(type);
        await cats.insertOne({ id: 1, slug: "root" });
        await cats.insertOne({ id: 2, slug: "kid", parentSlug: "root" });
        expect((await caught(cats.insertOne({ id: 3, slug: "x", parentSlug: "nope" }))).code).toBe(
          "FK_VIOLATION",
        );
      }
      // rule 22: the optional slug allows one empty value
      await table(fx.R22Cat).insertOne({ id: 4 });
      expect((await caught(table(fx.R22Cat).insertOne({ id: 5 }))).code).toBe("CONFLICT");
    });

    // WHY: the column change lifted the index and its foreign keys; the index came back filtered
    // (no foreign key points at the field any more) and re-adding the foreign key failed (1776).
    it("a required unique target turns optional as its foreign key goes: one run; a table outside the model refuses it", async () => {
      const first = [fx.R22Req, fx.R22Kid];
      expectSynced(await new SchemaSync(spaceOf(first)).run(first, { force: true }));
      expect(await referencing("r22_e_reqs")).toEqual(["FK_r22_f_kids_reqCode"]);
      const types = [fx.R22ReqOpt, fx.R22KidFree];
      expectSynced(await new SchemaSync(spaceOf(types)).run(types, { force: true }));
      await expectInSync(space, types);
      expect(await reqFilter()).toBe("([code] IS NOT NULL)");
      expect(await referencing("r22_e_reqs")).toEqual([]);

      // back to required, then a hand-made table's foreign key
      const required = [fx.R22Req, fx.R22KidFree];
      expectSynced(await new SchemaSync(spaceOf(required)).run(required, { force: true }));
      await driver.exec(
        `CREATE TABLE "r22_ext2" ("id" INT PRIMARY KEY, "code" NVARCHAR(255) NULL CONSTRAINT "FK_r22_ext2_code" REFERENCES "r22_e_reqs" ("code"))`,
      );
      const failed = await new SchemaSync(spaceOf(types)).run(types, { force: true });
      const reqs = failed.entries.find((e: any) => e.name === "r22_e_reqs")!;
      expect(reqs.errors?.join("\n")).toMatch(
        /"r22_e_reqs" is not changed: its unique index over "code" becomes filtered.*: foreign key "FK_r22_ext2_code" of "\w+\.r22_ext2" uses it\./,
      );
      expect(await referencing("r22_e_reqs")).toEqual(["FK_r22_ext2_code"]);
      const code = await driver.get<{ n: boolean }>(
        `SELECT is_nullable AS "n" FROM sys.columns WHERE object_id = OBJECT_ID(N'r22_e_reqs') AND name = N'code'`,
      );
      expect(code?.n).toBe(false);

      await driver.exec(`DROP TABLE "r22_ext2"`);
      expectSynced(await new SchemaSync(space).run(types, { force: true }));
      await expectInSync(space, types);
      expect(await reqFilter()).toBe("([code] IS NOT NULL)");
    });
  },
);
