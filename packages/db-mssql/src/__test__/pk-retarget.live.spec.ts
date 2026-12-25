import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

// Primary-key changes, rebuilt in place in one transaction:
// - a populated parent's key moves and the child retargets its FK, but a
//   child row has no match under the new key: the parent is rebuilt, the
//   child's step fails naming the pre-dropped FK once, and a re-run after
//   the row is fixed adds the FK (as on PostgreSQL and MySQL);
// - a key of one IDENTITY column becomes a key of two columns and back, the
//   IDENTITY added to a populated table numbering its rows; populated and
//   empty.

const DB = "atscript_p2_pk_retarget";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let pc: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;

async function childFkTarget(): Promise<string | undefined> {
  const row = await driver.get<{ col: string }>(
    `SELECT rc.name AS "col" FROM sys.foreign_key_columns fkc
       JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
      WHERE fkc.parent_object_id = OBJECT_ID(N'pkr_children')`,
  );
  return row?.col;
}

/** The primary key of `pkc_enrollments`: name and columns. */
async function enrollmentKey(): Promise<string> {
  const rows = await driver.all<{ name: string; col: string }>(
    `SELECT kc.name AS "name", c.name AS "col" FROM sys.key_constraints kc
       JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id
       JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
      WHERE kc.parent_object_id = OBJECT_ID(N'pkc_enrollments') AND kc.type = 'PK' ORDER BY ic.key_ordinal`,
  );
  return `${rows[0]?.name}(${rows.map((r) => r.col).join(", ")})`;
}

describe.skipIf(!reachable)("[mssql live] primary-key changes", () => {
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/pk-retarget.as");
    pc = await import("./fixtures/pk-composite.as");
    ({ driver, space } = await openMssqlSpace(DB));
  });

  afterAll(async () => {
    await space?.close();
    await dropMssqlDatabase(DB);
  });

  it("rebuilds the parent, names the dropped FK once, and adds it once the child row is fixed", async () => {
    const before = [fx.PkrParentBefore, fx.PkrChildBefore];
    const after = [fx.PkrParentAfter, fx.PkrChildAfter];
    expect((await new SchemaSync(space).run(before, { force: true })).status).toBe("synced");
    await driver.exec(
      `INSERT INTO "pkr_parents" ("code", "alt", "name") VALUES (N'c1', N'a1', N'P')`,
    );
    await driver.exec(`INSERT INTO "pkr_children" ("parentRef") VALUES (N'c1')`);
    expect(await childFkTarget()).toBe("code");

    const result = await new SchemaSync(space).run(after, { force: true, onError: "silent" });
    const parent = result.entries.find((e) => e.name === "pkr_parents")!;
    expect(parent.errors).toEqual([]);
    expect(parent.pkChange).toEqual({
      from: ["code"],
      to: ["alt"],
      rebuild: true,
      populated: true,
    });
    const child = result.entries.find((e) => e.name === "pkr_children")!;
    expect(child.status).toBe("error");
    expect(child.errors).toHaveLength(1);
    expect(child.errors[0]).toMatch(/^Index\/FK sync failed on pkr_children: /);
    expect(child.errors[0]).toContain(
      " Dropped foreign keys before the failure: parentRef — the ones still in the model",
    );
    expect(await childFkTarget()).toBeUndefined();

    await driver.exec(`UPDATE "pkr_children" SET "parentRef" = N'a1'`);
    const fixed = await new SchemaSync(space).run(after, { force: true });
    expect(fixed.status).toBe("synced");
    expect(fixed.entries.find((e) => e.name === "pkr_children")!.errors).toEqual([]);
    expect(await childFkTarget()).toBe("alt");
    expect((await new SchemaSync(space).run(after)).status).toBe("up-to-date");
  });

  it("moves a populated table from an IDENTITY key to a key of two columns", async () => {
    expect((await new SchemaSync(space).run([pc.PkcSingle], { force: true })).status).toBe(
      "synced",
    );
    await driver.exec(
      `INSERT INTO "pkc_enrollments" ("studentId", "courseId", "grade") VALUES (1, 1, N'A'), (1, 2, N'B')`,
    );

    const composite = await new SchemaSync(space).run([pc.PkcComposite], { force: true });
    expect(composite.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
    expect(composite.entries[0]!.pkChange).toEqual({
      from: ["id"],
      to: ["studentId", "courseId"],
      rebuild: true,
      populated: true,
    });
    expect(await enrollmentKey()).toBe("PK_pkc_enrollments(studentId, courseId)");
    expect(await driver.all(`SELECT * FROM "pkc_enrollments" ORDER BY "courseId"`)).toEqual([
      { studentId: 1, courseId: 1, grade: "A" },
      { studentId: 1, courseId: 2, grade: "B" },
    ]);
    expect(
      (await new SchemaSync(space).plan([pc.PkcComposite], { force: true })).entries[0]!.status,
    ).toBe("in-sync");
  });

  it("refuses the IDENTITY key back on the populated table (its new column holds no values yet)", async () => {
    const result = await new SchemaSync(space).run([pc.PkcSingle], {
      force: true,
      onError: "silent",
    });
    expect(result.status).toBe("refused");
    expect(result.entries.flatMap((e) => e.errors ?? []).join(" ")).toContain("the table has rows");
    expect(await enrollmentKey()).toBe("PK_pkc_enrollments(studentId, courseId)");
  });

  it("moves an empty table between the two keys", async () => {
    await driver.exec(`DELETE FROM "pkc_enrollments"`);
    const to = async (model: unknown, key: string) => {
      const result = await new SchemaSync(space).run([model as any], { force: true });
      expect(result.entries.flatMap((e) => e.errors ?? [])).toEqual([]);
      expect(result.status).toBe("synced");
      expect(await enrollmentKey()).toBe(key);
      expect(
        (await new SchemaSync(space).plan([model as any], { force: true })).entries[0]!.status,
      ).toBe("in-sync");
    };
    await to(pc.PkcSingle, "PK_pkc_enrollments(id)");
    const { insertedId } = await space
      .getTable(pc.PkcSingle)
      .insertOne({ studentId: 2, courseId: 1 });
    expect(insertedId).toBe(1);
    await driver.exec(`DELETE FROM "pkc_enrollments"`);
    await to(pc.PkcComposite, "PK_pkc_enrollments(studentId, courseId)");
    await to(pc.PkcSingle, "PK_pkc_enrollments(id)");
  });
});
