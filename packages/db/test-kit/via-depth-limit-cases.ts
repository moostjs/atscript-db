import { describe, it, expect } from "vite-plus/test";
import type { DbSpace } from "@atscript/db";

import { expectDbError } from "./aggregate-levels-cases";

/** `p` rejects with `DEPTH_EXCEEDED` at `field`. */
async function refused(p: Promise<unknown>, field: string, declared: number, actual: number) {
  expect(await expectDbError(p, "DEPTH_EXCEEDED")).toMatchObject({ field, declared, actual });
}

/** The first validation entry `p` rejects with. */
const entry = async (p: Promise<unknown>) =>
  (
    (await p.then(
      () => undefined,
      (e: unknown) => e,
    )) as any
  )?.errors?.[0];

/**
 * Shared cases (since 0.1.199) for a space holding the tables of
 * `fixtures/via-depth.as` (of each adapter): `@db.depth.limit` gates
 * `@db.rel.via` nested writes. An entry that creates or changes a target row
 * is a nesting level; an entry that only links an existing row by its key
 * (or unlinks it) is not — link-by-key works on a table without the
 * annotation. `VdTask` has no `@db.depth.limit` (0), `VdBoard` has 1.
 *
 * `setup()` gives the fixture module and the space.
 */
export function defineViaDepthLimitCases(
  setup: () => { fx: Record<string, any>; space: DbSpace },
): void {
  const fx = () => setup().fx;
  const t = (type: unknown): any => setup().space.getTable(type as never);
  const rows = (type: unknown) => t(type).findMany({ filter: {}, controls: { $sort: { id: 1 } } });
  /** `field` of every row of `type`, by id (adapter-neutral: no store-own fields). */
  const column = async (type: unknown, field: string) =>
    ((await rows(type)) as any[]).map((row) => row[field]);
  const tagIdsOf = async (junction: unknown, key: string, id: unknown) =>
    (
      (await t(junction).findMany({
        filter: { [key]: id },
        controls: { $sort: { tagId: 1 } },
      })) as any[]
    ).map((j) => j.tagId);

  const seedTag = async (label: string) => (await t(fx().VdTag).insertOne({ label })).insertedId;

  describe("@db.depth.limit on @db.rel.via nested writes (since 0.1.199)", () => {
    describe("no @db.depth.limit (0)", () => {
      it("insert: an inline-created M:N row is refused before anything is written", async () => {
        await refused(
          t(fx().VdTask).insertOne({ title: "a", tags: [{ label: "new" }] }),
          "tags",
          0,
          1,
        );
        await refused(
          t(fx().VdTask).insertMany([{ title: "a" }, { title: "b", tags: [{ label: "new" }] }]),
          "[1].tags",
          0,
          1,
        );
        expect(await rows(fx().VdTask)).toEqual([]);
        expect(await rows(fx().VdTag)).toEqual([]);
      });

      it("replace: a created row and a keyed row carrying other fields are refused", async () => {
        const tagId = await seedTag("t");
        const { insertedId: id } = await t(fx().VdTask).insertOne({ title: "a" });
        await refused(
          t(fx().VdTask).replaceOne({ id, title: "b", tags: [{ label: "new" }] }),
          "tags",
          0,
          1,
        );
        await refused(
          t(fx().VdTask).replaceOne({ id, title: "b", tags: [{ id: tagId, label: "renamed" }] }),
          "tags",
          0,
          1,
        );
        expect(await column(fx().VdTask, "title")).toEqual(["a"]);
        expect(await column(fx().VdTag, "label")).toEqual(["t"]);
      });

      it("patch: every operator entry that creates or changes a target row is refused", async () => {
        const tagId = await seedTag("t");
        const { insertedId: id } = await t(fx().VdTask).insertOne({
          title: "a",
          tags: [{ id: tagId }],
        });
        for (const tags of [
          { $insert: [{ label: "new" }] },
          { $replace: [{ label: "new" }] },
          { $replace: [{ id: tagId, label: "renamed" }] },
          { $upsert: [{ label: "new" }] },
          { $upsert: [{ id: tagId, label: "renamed" }] },
          { $update: [{ id: tagId, label: "renamed" }] },
          { $remove: [{ id: tagId }], $insert: [{ label: "new" }] },
        ]) {
          await refused(t(fx().VdTask).updateOne({ id, tags }), "tags", 0, 1);
        }
        expect(await column(fx().VdTag, "label")).toEqual(["t"]);
        expect(await tagIdsOf(fx().VdTaskTag, "taskId", id)).toEqual([tagId]);
      });

      it("link-by-key and unlink are accepted in every mode", async () => {
        const one = await seedTag("one");
        const two = await seedTag("two");
        // insert: a keyed entry is linked only — its other fields are not written
        const { insertedId: id } = await t(fx().VdTask).insertOne({
          title: "a",
          tags: [{ id: one }, { id: two, label: "ignored" }],
        });
        expect(await tagIdsOf(fx().VdTaskTag, "taskId", id)).toEqual([one, two]);
        // replace: key-only entries relink, an empty array unlinks all
        await t(fx().VdTask).replaceOne({ id, title: "b", tags: [{ id: two }] });
        expect(await tagIdsOf(fx().VdTaskTag, "taskId", id)).toEqual([two]);
        await t(fx().VdTask).replaceOne({ id, title: "b", tags: [] });
        expect(await tagIdsOf(fx().VdTaskTag, "taskId", id)).toEqual([]);
        // patch: $insert / $replace by key, $remove
        await t(fx().VdTask).updateOne({ id, tags: { $insert: [{ id: one }, { id: two }] } });
        expect(await tagIdsOf(fx().VdTaskTag, "taskId", id)).toEqual([one, two]);
        await t(fx().VdTask).updateOne({ id, tags: { $remove: [{ id: one }] } });
        expect(await tagIdsOf(fx().VdTaskTag, "taskId", id)).toEqual([two]);
        await t(fx().VdTask).updateOne({ id, tags: { $replace: [{ id: one }] } });
        expect(await tagIdsOf(fx().VdTaskTag, "taskId", id)).toEqual([one]);
        expect(await column(fx().VdTag, "label")).toEqual(["one", "two"]);
      });

      it("validateRows reports the refusal at the M:N field", async () => {
        expect(
          await t(fx().VdTask).validateRows([{ title: "a", tags: [{ label: "new" }] }]),
        ).toEqual([
          {
            index: 0,
            path: "tags",
            message: expect.stringContaining("@db.depth.limit 0"),
            code: "DEPTH_EXCEEDED",
          },
        ]);
        const tagId = await seedTag("t");
        expect(await t(fx().VdTask).validateRows([{ title: "a", tags: [{ id: tagId }] }])).toEqual(
          [],
        );
      });
    });

    describe("@db.depth.limit 1", () => {
      it("one level of created / changed M:N rows is accepted in every mode", async () => {
        const { insertedId: id } = await t(fx().VdBoard).insertOne({
          title: "b",
          tags: [{ label: "one" }],
        });
        const [one] = await tagIdsOf(fx().VdBoardTag, "boardId", id);
        expect(await column(fx().VdTag, "label")).toEqual(["one"]);
        await t(fx().VdBoard).replaceOne({
          id,
          title: "b",
          tags: [{ id: one, label: "renamed" }, { label: "two" }],
        });
        await t(fx().VdBoard).updateOne({ id, tags: { $insert: [{ label: "three" }] } });
        await t(fx().VdBoard).updateOne({ id, tags: { $update: [{ id: one, label: "again" }] } });
        expect(await column(fx().VdTag, "label")).toEqual(["again", "two", "three"]);
        expect(await tagIdsOf(fx().VdBoardTag, "boardId", id)).toHaveLength(3);
      });

      it("a level below a created M:N row is counted", async () => {
        await refused(
          t(fx().VdBoard).insertOne({
            title: "b",
            tags: [{ label: "new", notes: [{ body: "n" }] }],
          }),
          "tags[0].notes",
          1,
          2,
        );
        expect(await rows(fx().VdBoard)).toEqual([]);
        expect(await rows(fx().VdTag)).toEqual([]);
        const { insertedId: id } = await t(fx().VdBoard).insertOne({ title: "b" });
        await refused(
          t(fx().VdBoard).replaceOne({
            id,
            title: "b",
            tags: [{ label: "new", notes: [{ body: "n" }] }],
          }),
          "tags[0].notes",
          1,
          2,
        );
        await refused(
          t(fx().VdBoard).updateOne({
            id,
            tags: { $insert: [{ label: "new", notes: { $insert: [{ body: "n" }] } }] },
          }),
          "tags[0].notes",
          1,
          2,
        );
        expect(await rows(fx().VdTag)).toEqual([]);
      });

      it("a FROM → VIA chain counts both levels (comments.tags)", async () => {
        await refused(
          t(fx().VdBoard).insertOne({
            title: "b",
            comments: [{ body: "c", tags: [{ label: "new" }] }],
          }),
          "comments[0].tags",
          1,
          2,
        );
        expect(await rows(fx().VdComment)).toEqual([]);
        expect(await rows(fx().VdTag)).toEqual([]);
        // a comment linking an existing tag by key stays one level deep
        const tagId = await seedTag("t");
        const { insertedId: id } = await t(fx().VdBoard).insertOne({
          title: "b",
          comments: [{ body: "c", tags: [{ id: tagId }] }],
        });
        const [comment] = (await rows(fx().VdComment)) as any[];
        expect(comment).toMatchObject({ body: "c", boardId: id });
        expect(await tagIdsOf(fx().VdCommentTag, "commentId", comment.id)).toEqual([tagId]);
      });

      it("a created M:N row is validated before anything is written", async () => {
        expect((await entry(t(fx().VdBoard).insertOne({ title: "b", tags: [{}] })))?.path).toBe(
          "tags.0.label",
        );
        expect(await rows(fx().VdBoard)).toEqual([]);
      });
    });
  });

  describe("a @db.rel.via value that is not an array (since 0.1.199)", () => {
    it("insert / replace: refused with TYPE_ARRAY, never dropped", async () => {
      for (const type of [fx().VdTask, fx().VdBoard]) {
        for (const tags of [{ label: "x" }, { $insert: [{ label: "x" }] }, "x"]) {
          expect(await entry(t(type).insertOne({ title: "a", tags }))).toMatchObject({
            path: "tags",
            code: "TYPE_ARRAY",
          });
        }
      }
      expect(await rows(fx().VdTask)).toEqual([]);
      expect(await rows(fx().VdBoard)).toEqual([]);
      const { insertedId: id } = await t(fx().VdBoard).insertOne({ title: "a" });
      expect(
        await entry(t(fx().VdBoard).replaceOne({ id, title: "b", tags: { label: "x" } })),
      ).toMatchObject({ path: "tags", code: "TYPE_ARRAY" });
      expect(await column(fx().VdBoard, "title")).toEqual(["a"]);
      expect(await rows(fx().VdTag)).toEqual([]);
    });

    it("patch: a value that is no operator object keeps NAV_PATCH_PLAIN_VALUE", async () => {
      const { insertedId: id } = await t(fx().VdBoard).insertOne({ title: "a" });
      for (const tags of [{ label: "x" }, [{ label: "x" }]]) {
        expect(await entry(t(fx().VdBoard).updateOne({ id, tags }))).toMatchObject({
          path: "tags",
          code: "NAV_PATCH_PLAIN_VALUE",
        });
      }
      expect(await rows(fx().VdTag)).toEqual([]);
    });
  });
}
