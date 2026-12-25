import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vite-plus/test";
import { DbSpace, type DbError } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";

import type { MssqlDriver } from "../driver/mssql-driver";
import { MssqlAdapter } from "../mssql-adapter";
import { dropMssqlDatabase, mssqlReachable, openMssqlSpace } from "./live-server";
import { caught, prepareFixtures } from "./test-utils";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// The foreign keys against a live SQL Server (2025 by default; 2022 with
// ATSCRIPT_MSSQL_LANE=2022), rule 9: the server checks every key (547), as
// PostgreSQL and MySQL do — no parent is read before a write, a missing one
// is FK_VIOLATION, a referenced one CONFLICT / FK_RESTRICT — while Atscript DB
// runs cascade, set-null and set-default before the delete, in its
// transaction (`enforcesForeignKeyExistence()`).

const DB = "atscript_par_fk";

const reachable = await mssqlReachable();

let fx: Record<string, any>;
let driver: MssqlDriver;
let space: DbSpace;
/** The statements sent since the last `beforeEach` (pool and transactions). */
let sent: string[] = [];

const table = (type: unknown): any => space.getTable(type as any);
const owners = () => table(fx.FxOwner);
const projects = () => table(fx.FxProject);
const tasks = () => table(fx.FxTask);
const notes = () => table(fx.FxNote);
const nodes = () => table(fx.FxNode);
const all = (type: unknown) =>
  table(type).findMany({ filter: {}, controls: { $sort: { id: 1 } } }) as Promise<
    Array<Record<string, any>>
  >;
/** The `CONFLICT` entry of the core's restrict count: owner 1's note. */
const restrictedByNote = expect.objectContaining({
  path: "fx_owners",
  code: "FK_RESTRICT",
  params: { table: "fx_owners", referencedBy: "fx_notes", fields: ["ownerId"] },
});
/** Statements that read `name` — a parent look-up would. */
const readsOf = (name: string) =>
  sent.filter((sql) => /^\s*SELECT/i.test(sql) && sql.includes(`"${name}"`));

/** Records every `run` / `exec` of `target` (a driver's `all` / `get` run through `run`) into {@link sent}. */
function traced<T extends { run: Function; exec: Function }>(target: T): T {
  const run = target.run.bind(target);
  const exec = target.exec.bind(target);
  target.run = ((sql: string, params?: unknown[]) => {
    sent.push(sql);
    return run(sql, params);
  }) as T["run"];
  target.exec = ((sql: string) => {
    sent.push(sql);
    return exec(sql);
  }) as T["exec"];
  return target;
}

describe.skipIf(!reachable)(
  "[mssql live] foreign keys: the server checks, the core cascades",
  () => {
    beforeAll(async () => {
      await prepareFixtures();
      fx = await import("./fixtures/fk-existence.as");
      ({ driver, space } = await openMssqlSpace(DB));
      const result = await new SchemaSync(space).run(
        [
          fx.FxOwner,
          fx.FxProject,
          fx.FxTask,
          fx.FxNote,
          fx.FxInvoice,
          fx.FxBadge,
          fx.FxTag,
          fx.FxProjectTag,
          fx.FxNode,
          fx.FxFolder,
          fx.FxFile,
          fx.FxOrder,
          fx.FxLine,
          fx.FxPost,
          fx.FxComment,
          fx.FxReaction,
        ],
        { force: true },
      );
      expect(result.entries.flatMap((e: any) => e.errors ?? [])).toEqual([]);
      traced(driver);
      const begin = driver.begin.bind(driver);
      driver.begin = async (isolation) => {
        sent.push("BEGIN");
        return traced(await begin(isolation));
      };
    });

    afterAll(async () => {
      await space?.close();
      await dropMssqlDatabase(DB);
    });

    beforeEach(async () => {
      await driver.exec(
        `DELETE FROM "fx_reactions"; UPDATE "fx_comments" SET "parentId" = NULL; ` +
          `DELETE FROM "fx_comments"; DELETE FROM "fx_posts"; ` +
          `DELETE FROM "fx_lines"; DELETE FROM "fx_orders"; DELETE FROM "fx_project_tags"; ` +
          `DELETE FROM "fx_tags"; DELETE FROM "fx_tasks"; DELETE FROM "fx_notes"; ` +
          `DELETE FROM "fx_invoices"; DELETE FROM "fx_badges"; DELETE FROM "fx_files"; ` +
          `DELETE FROM "fx_folders"; DELETE FROM "fx_projects"; UPDATE "fx_nodes" SET "parentId" = NULL; ` +
          `DELETE FROM "fx_nodes"; DELETE FROM "fx_owners"`,
      );
      await owners().insertMany([
        { id: 1, name: "Ann" },
        { id: 2, name: "Bob" },
      ]);
      sent = [];
    });

    describe("writes", () => {
      it("a key naming no row: FK_VIOLATION from the server at the key's path, no parent read first", async () => {
        const missing = await caught(projects().insertOne({ title: "p", ownerId: 9 }));
        expect(missing.code).toBe("FK_VIOLATION");
        expect(missing.errors).toEqual([
          expect.objectContaining({
            path: "ownerId",
            code: "FK_MISSING",
            params: { fields: ["ownerId"], target: "fx_owners" },
          }),
        ]);
        // one statement, outside a transaction: no look-up
        expect(readsOf("fx_owners")).toEqual([]);
        expect(sent).not.toContain("BEGIN");

        const { insertedId } = await projects().insertOne({ title: "p", ownerId: 1 });
        for (const write of [
          () => projects().updateOne({ id: insertedId, ownerId: 9 }),
          () => projects().replaceOne({ id: insertedId, title: "p", ownerId: 9 }),
          () => projects().updateMany({ id: insertedId }, { ownerId: 9 }),
          () => projects().bulkUpdate([{ id: insertedId, ownerId: 9 }]),
        ]) {
          const error = await caught(write());
          expect(error.code).toBe("FK_VIOLATION");
          expect(error.errors[0]).toMatchObject({ path: "ownerId", code: "FK_MISSING" });
        }
        expect(readsOf("fx_owners")).toEqual([]);
        expect((await all(fx.FxProject)).map((p) => p.ownerId)).toEqual([1]);
      });

      it("a row taking a stored key and naming no parent: the key's CONFLICT comes first, as on PostgreSQL", async () => {
        await nodes().insertOne({ id: 1, label: "root" });
        const error = await caught(nodes().insertOne({ id: 1, label: "again", parentId: 9 }));
        expect(error.code).toBe("CONFLICT");
        expect(error.errors[0]).toMatchObject({ path: "id" });
      });

      it("a composite key naming no row: one entry per field", async () => {
        await table(fx.FxOrder).insertOne({ tenant: "t", no: 1 });
        await table(fx.FxLine).insertOne({ id: 1, tenant: "t", no: 1 });
        const error = await caught(table(fx.FxLine).insertOne({ id: 2, tenant: "t", no: 2 }));
        expect(error.code).toBe("FK_VIOLATION");
        expect(error.errors.map((e) => [e.path, e.code])).toEqual([
          ["tenant", "FK_MISSING"],
          ["no", "FK_MISSING"],
        ]);
      });

      it("a field operation on a key reaches the server, which checks its result", async () => {
        const { insertedId: projectId } = await projects().insertOne({ title: "p", ownerId: 1 });
        const { insertedId } = await tasks().insertOne({ title: "t", projectId, reviewerId: 1 });
        await tasks().updateOne({ id: insertedId, reviewerId: { $inc: 1 } });
        expect((await tasks().findById(insertedId)).reviewerId).toBe(2);
        const error = await caught(tasks().updateOne({ id: insertedId, reviewerId: { $mul: 50 } }));
        expect(error.code).toBe("FK_VIOLATION");
        expect(error.errors[0]).toMatchObject({ path: "reviewerId", code: "FK_MISSING" });
        expect((await tasks().findById(insertedId)).reviewerId).toBe(2);
      });

      it("a batch with a parent and its child: written when the parent comes first", async () => {
        await nodes().insertMany([
          { id: 1, label: "root" },
          { id: 2, label: "kid", parentId: 1 },
        ]);
        expect(readsOf("fx_nodes")).toEqual([]);
        expect((await all(fx.FxNode)).map((n) => [n.id, n.parentId])).toEqual([
          [1, null],
          [2, 1],
        ]);
        // a child before its parent in one batch: the server checks the
        // statement as a whole (PostgreSQL does too; MySQL checks row by row)
        await nodes().insertMany([
          { id: 4, label: "kid", parentId: 3 },
          { id: 3, label: "root" },
        ]);
        expect((await nodes().findById(4)).parentId).toBe(3);
      });
    });

    describe("deletes", () => {
      it("a referenced row: one DELETE, refused by the server as CONFLICT / FK_RESTRICT", async () => {
        await nodes().insertMany([
          { id: 1, label: "root" },
          { id: 2, label: "kid", parentId: 1 },
        ]);
        sent = [];
        for (const remove of [() => nodes().deleteOne(1), () => nodes().deleteMany({ id: 1 })]) {
          const error = await caught(remove());
          expect(error.code).toBe("CONFLICT");
          expect(error.errors).toEqual([
            expect.objectContaining({
              path: "fx_nodes",
              code: "FK_RESTRICT",
              params: { table: "fx_nodes", referencedBy: "fx_nodes" },
            }),
          ]);
        }
        // no read, no transaction: nothing references fx_nodes with an action the core runs
        expect(sent).toHaveLength(2);
        expect(sent.every((sql) => /^\s*DELETE/i.test(sql))).toBe(true);
        expect(await all(fx.FxNode)).toHaveLength(2);
      });

      it("a cascade and a restrict child: the restrict children are counted first, nothing is written", async () => {
        const { insertedId: projectId } = await projects().insertOne({ title: "p", ownerId: 1 });
        await tasks().insertOne({ title: "t", projectId, reviewerId: 1 });
        await notes().insertOne({ ownerId: 1, text: "keep me" });
        sent = [];
        for (const remove of [() => owners().deleteOne(1), () => owners().deleteMany({ id: 1 })]) {
          const error = await caught(remove());
          expect(error.code).toBe("CONFLICT");
          expect(error.errors).toEqual([restrictedByNote]);
        }
        expect(readsOf("fx_notes")).toHaveLength(2);
        expect(sent[0]).toBe("BEGIN");
        // refused before the cascade: no DELETE, no set-null UPDATE
        expect(sent.filter((sql) => /\b(DELETE|UPDATE)\b/i.test(sql))).toEqual([]);
        expect((await all(fx.FxProject)).map((p) => p.id)).toEqual([projectId]);
        expect((await all(fx.FxTask)).map((t) => t.reviewerId)).toEqual([1]);
        expect(await all(fx.FxOwner)).toHaveLength(2);
      });

      it("inside a caller's transaction that catches the refusal and commits, the cascade children are kept", async () => {
        await projects().insertMany([
          { title: "p1", ownerId: 1 },
          { title: "p2", ownerId: 1 },
        ]);
        await notes().insertOne({ ownerId: 1, text: "keep me" });
        // a nested call joins without a savepoint, and SQL Server keeps the
        // transaction open after a refused statement: the commit keeps
        // whatever ran before the refusal
        const errors: DbError[] = [];
        await owners().dbAdapter.withTransaction(async () => {
          errors.push(await caught(owners().deleteOne(1)));
          errors.push(await caught(owners().deleteMany({ id: 1 })));
        });
        expect(errors.map((e) => e.code)).toEqual(["CONFLICT", "CONFLICT"]);
        for (const error of errors) expect(error.errors).toEqual([restrictedByNote]);
        expect((await all(fx.FxProject)).map((p) => [p.title, p.ownerId])).toEqual([
          ["p1", 1],
          ["p2", 1],
        ]);
        expect((await all(fx.FxOwner)).map((o) => o.id)).toEqual([1, 2]);
        expect(await all(fx.FxNote)).toHaveLength(1);
      });

      for (const [rule, type, name] of [
        ["no action", "FxInvoice", "fx_invoices"],
        ["noAction", "FxBadge", "fx_badges"],
      ] as const) {
        it(`a cascade child and a child whose key has ${rule}, in a caller's transaction that catches the refusal and commits: the projects are kept`, async () => {
          await projects().insertMany([
            { title: "p1", ownerId: 1 },
            { title: "p2", ownerId: 1 },
          ]);
          await table(fx[type]).insertOne({ ownerId: 1 });
          sent = [];
          const errors: DbError[] = [];
          await owners().dbAdapter.withTransaction(async () => {
            errors.push(await caught(owners().deleteOne(1)));
            errors.push(await caught(owners().deleteMany({ id: 1 })));
          });
          expect(errors.map((e) => e.code)).toEqual(["CONFLICT", "CONFLICT"]);
          for (const error of errors) {
            expect(error.errors).toEqual([
              expect.objectContaining({
                path: "fx_owners",
                code: "FK_RESTRICT",
                params: { table: "fx_owners", referencedBy: name, fields: ["ownerId"] },
              }),
            ]);
          }
          // counted before the cascade: no DELETE, no set-null UPDATE reached the server
          expect(readsOf(name)).toHaveLength(2);
          expect(sent.filter((sql) => /\b(DELETE|UPDATE)\b/i.test(sql))).toEqual([]);
          expect((await all(fx.FxProject)).map((p) => [p.title, p.ownerId])).toEqual([
            ["p1", 1],
            ["p2", 1],
          ]);
          expect((await all(fx.FxOwner)).map((o) => o.id)).toEqual([1, 2]);
          expect(await all(fx[type])).toHaveLength(1);
        });
      }

      it("a self-reference: the server checks it at the end of the DELETE, so the core counts only the rows that stay", async () => {
        const folders = () => table(fx.FxFolder);
        await folders().insertMany([
          { id: 1 },
          { id: 2, parentId: 1 },
          { id: 3 },
          { id: 4, parentId: 3 },
        ]);
        await table(fx.FxFile).insertMany([{ folderId: 2 }, { folderId: 3 }]);
        // a folder with its subfolder: one DELETE for both, its files first
        await folders().deleteMany({ id: { $in: [1, 2] } });
        expect((await all(fx.FxFolder)).map((f) => f.id)).toEqual([3, 4]);
        expect((await all(fx.FxFile)).map((f) => f.folderId)).toEqual([3]);
        // a folder without its subfolder: refused before its files go
        const errors: DbError[] = [];
        await folders().dbAdapter.withTransaction(async () => {
          errors.push(await caught(folders().deleteOne(3)));
        });
        expect(errors.map((e) => e.code)).toEqual(["CONFLICT"]);
        expect(errors[0]!.errors).toEqual([
          expect.objectContaining({
            path: "fx_folders",
            code: "FK_RESTRICT",
            params: { table: "fx_folders", referencedBy: "fx_folders", fields: ["parentId"] },
          }),
        ]);
        expect((await all(fx.FxFile)).map((f) => f.folderId)).toEqual([3]);
        expect((await all(fx.FxFolder)).map((f) => f.id)).toEqual([3, 4]);
      });

      it("a tree in one table with other cascade children: the post, both comments and the reaction go, in either order of registration", async () => {
        // comment 2 answers comment 1 and has a reaction: its reactions must be
        // gone before a statement deletes it (the server checks at its end)
        const seed = async () => {
          await table(fx.FxPost).insertOne({ id: 1 });
          await table(fx.FxComment).insertMany([
            { id: 1, postId: 1 },
            { id: 2, postId: 1, parentId: 1 },
          ]);
          await table(fx.FxReaction).insertOne({ id: 1, commentId: 2 });
        };
        // a space per order of registration: the comments' self-reference
        // first among the keys to fx_comments, or the reactions' key first
        for (const order of [
          [fx.FxPost, fx.FxComment, fx.FxReaction],
          [fx.FxPost, fx.FxReaction, fx.FxComment],
        ]) {
          const ordered = new DbSpace(() => new MssqlAdapter(driver));
          for (const type of order) ordered.getTable(type);
          const tableOf = (type: unknown): any => ordered.getTable(type as any);
          await seed();
          await expect(tableOf(fx.FxPost).deleteOne(1)).resolves.toEqual({ deletedCount: 1 });
          for (const type of [fx.FxPost, fx.FxComment, fx.FxReaction]) {
            expect(await all(type)).toEqual([]);
          }
          await seed();
          await tableOf(fx.FxComment).deleteMany({ postId: 1 });
          expect(await all(fx.FxComment)).toEqual([]);
          expect(await all(fx.FxReaction)).toEqual([]);
          expect((await all(fx.FxPost)).map((p) => p.id)).toEqual([1]);
          await table(fx.FxPost).deleteOne(1);
        }
      });

      it("cascade and set-null run in the core, before the delete", async () => {
        const { insertedId: p1 } = await projects().insertOne({ title: "of Ann", ownerId: 1 });
        const { insertedId: p2 } = await projects().insertOne({ title: "of Bob", ownerId: 2 });
        await tasks().insertMany([
          { title: "a", projectId: p1, reviewerId: 2 },
          { title: "b", projectId: p2, reviewerId: 2 },
          { title: "c", projectId: p1, reviewerId: 1 },
        ]);
        await owners().deleteOne(2);
        expect((await all(fx.FxProject)).map((p) => p.id)).toEqual([p1]);
        expect((await all(fx.FxTask)).map((t) => [t.title, t.reviewerId])).toEqual([
          ["a", null],
          ["c", 1],
        ]);
        await owners().deleteMany({});
        expect(await all(fx.FxProject)).toEqual([]);
        expect(await all(fx.FxTask)).toEqual([]);
      });
    });

    describe("nested writes: the parent is written before its children", () => {
      it("three levels, a new TO parent and VIA tags are written whole", async () => {
        const { insertedId: tagId } = await table(fx.FxTag).insertOne({ name: "known" });
        await owners().insertOne({
          id: 3,
          name: "Cid",
          projects: [{ title: "p", tasks: [{ title: "t1" }, { title: "t2", reviewerId: 1 }] }],
        });
        const project = (await all(fx.FxProject)).find((p) => p.ownerId === 3);
        expect(project).toBeDefined();
        expect((await all(fx.FxTask)).map((t) => [t.title, t.projectId, t.reviewerId])).toEqual([
          ["t1", project!.id, null],
          ["t2", project!.id, 1],
        ]);
        const { insertedId } = await projects().insertOne({
          title: "q",
          owner: { id: 4, name: "Dee" },
          tags: [{ id: tagId }, { name: "new" }],
        });
        expect(await projects().findById(insertedId)).toMatchObject({ ownerId: 4 });
        expect(await all(fx.FxProjectTag)).toHaveLength(2);
        // no parent read before any of these writes
        expect(readsOf("fx_owners")).toEqual([]);
      });

      it("a key naming no row two levels down: FK_VIOLATION at its nested path, nothing written", async () => {
        const error = await caught(
          owners().insertOne({
            id: 5,
            name: "Eve",
            projects: [{ title: "p", tasks: [{ title: "t", reviewerId: 9 }] }],
          }),
        );
        expect(error.code).toBe("FK_VIOLATION");
        expect(error.errors[0]).toMatchObject({ code: "FK_MISSING" });
        expect(error.errors[0]!.path).toMatch(/^projects.*tasks.*reviewerId$/);
        expect(await owners().findById(5)).toBeNull();
        expect(await all(fx.FxProject)).toEqual([]);
        expect(await all(fx.FxTask)).toEqual([]);
      });
    });
  },
);
