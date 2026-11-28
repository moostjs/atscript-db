import { describe, it, expect, beforeAll, vi } from "vite-plus/test";
import { ValidatorError } from "@atscript/typescript/utils";
import type { FilterExpr } from "@uniqu/core";

import { AtscriptDbTable } from "../table/db-table";
import { DbSpace } from "../table/db-space";
import { BaseDbAdapter } from "../base-adapter";
import { DbError, DepthLimitExceededError } from "../db-error";
import { prepareFixtures } from "./test-utils";
import type {
  DbQuery,
  TDbInsertResult,
  TDbInsertManyResult,
  TDbUpdateResult,
  TDbDeleteResult,
} from "../types";

let DeepZero: any;
let DeepTwo: any;
let DeepTwoChild: any;
let DeepTwoGrandchild: any;
let DeepTwoGreatGrandchild: any;
let DeepZeroChild: any;
let ImplicitDefault: any;
let ImplicitDefaultChild: any;
let DeepTree: any;
let DeepVia: any;
let DeepViaOne: any;

/** A row of `DeepViaOne` carrying `over`. */
const row = (over: Record<string, unknown>) => ({ id: 1, name: "a", ...over });
/** A `DeepViaOne` row with one comment carrying `tags`. */
const commentRow = (tags: unknown) => row({ comments: [{ body: "c", tags }] });

class InMemoryAdapter extends BaseDbAdapter {
  private _store: Array<Record<string, unknown>> = [];
  private _nextId = 1;

  // Report native FK support so the generic layer skips application-level FK
  // validation — the fixture's nested chains insert grandchildren before the
  // middle child exists at validation time, which would otherwise spuriously
  // fail before the depth check was even consulted.
  supportsNativeForeignKeys(): boolean {
    return true;
  }

  async insertOne(data: Record<string, unknown>): Promise<TDbInsertResult> {
    const id = (data.id as number) ?? this._nextId++;
    this._store.push({ ...data, id });
    return { insertedId: id };
  }
  async insertMany(data: Array<Record<string, unknown>>): Promise<TDbInsertManyResult> {
    const ids: number[] = [];
    for (const item of data) {
      const result = await this.insertOne(item);
      ids.push(result.insertedId as number);
    }
    return { insertedCount: ids.length, insertedIds: ids };
  }
  async replaceOne(_f: FilterExpr, _d: Record<string, unknown>): Promise<TDbUpdateResult> {
    return { matchedCount: 0, modifiedCount: 0 };
  }
  async updateOne(_f: FilterExpr, _d: Record<string, unknown>): Promise<TDbUpdateResult> {
    return { matchedCount: 0, modifiedCount: 0 };
  }
  async deleteOne(_f: FilterExpr): Promise<TDbDeleteResult> {
    return { deletedCount: 0 };
  }
  async findOne(_q: DbQuery): Promise<Record<string, unknown> | null> {
    return null;
  }
  async findMany(_q: DbQuery): Promise<Array<Record<string, unknown>>> {
    return this._store;
  }
  async count(_q: DbQuery): Promise<number> {
    return this._store.length;
  }
  async updateMany(_f: FilterExpr, _d: Record<string, unknown>): Promise<TDbUpdateResult> {
    return { matchedCount: 0, modifiedCount: 0 };
  }
  async replaceMany(_f: FilterExpr, _d: Record<string, unknown>): Promise<TDbUpdateResult> {
    return { matchedCount: 0, modifiedCount: 0 };
  }
  async deleteMany(_f: FilterExpr): Promise<TDbDeleteResult> {
    return { deletedCount: 0 };
  }
  async syncIndexes(): Promise<void> {}
  async ensureTable(): Promise<void> {}
}

describe("AtscriptDbTable — @db.depth.limit enforcement", () => {
  beforeAll(async () => {
    await prepareFixtures();
    const mod = await import("./fixtures/depth-limit.as");
    DeepZero = mod.DeepZero;
    DeepZeroChild = mod.DeepZeroChild;
    DeepTwo = mod.DeepTwo;
    DeepTwoChild = mod.DeepTwoChild;
    DeepTwoGrandchild = mod.DeepTwoGrandchild;
    DeepTwoGreatGrandchild = mod.DeepTwoGreatGrandchild;
    ImplicitDefault = mod.ImplicitDefault;
    ImplicitDefaultChild = mod.ImplicitDefaultChild;
    DeepTree = mod.DeepTree;
    DeepVia = mod.DeepVia;
    DeepViaOne = mod.DeepViaOne;
  });

  function newSpace(): DbSpace {
    const space = new DbSpace(() => new InMemoryAdapter());
    // Prime all tables so the write resolver can reach them.
    space.getTable(DeepZero);
    space.getTable(DeepZeroChild);
    space.getTable(DeepTwo);
    space.getTable(DeepTwoChild);
    space.getTable(DeepTwoGrandchild);
    space.getTable(DeepTwoGreatGrandchild);
    space.getTable(ImplicitDefault);
    space.getTable(ImplicitDefaultChild);
    space.getTable(DeepTree);
    return space;
  }

  it("accepts flat payloads regardless of declared depth", async () => {
    const space = newSpace();
    const zero = space.getTable(DeepZero) as AtscriptDbTable;
    const two = space.getTable(DeepTwo) as AtscriptDbTable;
    const implicit = space.getTable(ImplicitDefault) as AtscriptDbTable;

    await expect(zero.insertOne({ name: "a" })).resolves.toMatchObject({ insertedId: 1 });
    await expect(two.insertOne({ name: "b" })).resolves.toMatchObject({ insertedId: 1 });
    await expect(implicit.insertOne({ name: "c" })).resolves.toMatchObject({ insertedId: 1 });
  });

  it("rejects any nested children on @db.depth.limit 0", async () => {
    const space = newSpace();
    const zero = space.getTable(DeepZero) as AtscriptDbTable;
    await expect(zero.insertOne({ name: "a", children: [{ title: "x" }] })).rejects.toBeInstanceOf(
      DepthLimitExceededError,
    );
  });

  it("rejects any nested children on unannotated table (breaking change path)", async () => {
    const space = newSpace();
    const implicit = space.getTable(ImplicitDefault) as AtscriptDbTable;
    try {
      await implicit.insertOne({ name: "a", children: [{ title: "x" }] });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DepthLimitExceededError);
      const e = err as DepthLimitExceededError;
      expect(e.declared).toBe(0);
      expect(e.actual).toBe(1);
      expect(e.field).toBe("children");
    }
  });

  it("accepts one level of nesting on @db.depth.limit 2", async () => {
    const space = newSpace();
    const two = space.getTable(DeepTwo) as AtscriptDbTable;
    // Don't care about insert success past the depth check — the test is about the check.
    const p = two.insertOne({ name: "a", children: [{ title: "x" }] });
    // Depth check passes; downstream write may or may not succeed via the mock.
    await expect(p).resolves.toBeDefined();
  });

  it("accepts two levels of nesting on @db.depth.limit 2", async () => {
    const space = newSpace();
    const two = space.getTable(DeepTwo) as AtscriptDbTable;
    const p = two.insertOne({
      name: "a",
      children: [{ title: "x", grandchildren: [{ label: "y" }] }],
    });
    await expect(p).resolves.toBeDefined();
  });

  it("rejects three levels of nesting on @db.depth.limit 2 (depth+1)", async () => {
    const space = newSpace();
    const two = space.getTable(DeepTwo) as AtscriptDbTable;
    try {
      await two.insertOne({
        name: "a",
        children: [
          {
            title: "x",
            grandchildren: [
              {
                label: "y",
                greatgrandchildren: [{ tag: "z" }],
              },
            ],
          },
        ],
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DepthLimitExceededError);
      const e = err as DepthLimitExceededError;
      expect(e.declared).toBe(2);
      expect(e.actual).toBe(3);
      expect(e.field).toBe("children[0].grandchildren[0].greatgrandchildren");
    }
  });

  it("validateRows reports the refusal with the write's DbError code (since 0.1.173)", async () => {
    const two = newSpace().getTable(DeepZero) as AtscriptDbTable;
    expect(await two.validateRows([{ name: "a", children: [{ title: "x" }] }])).toEqual([
      {
        index: 0,
        path: "children",
        message: expect.stringContaining("@db.depth.limit 0"),
        code: "DEPTH_EXCEEDED",
      },
    ]);
  });

  it("validateRows reports a DbError without entries as a row problem of its own", async () => {
    // A refusal that names no field (`errors: []`) must not vanish: the row
    // would read as valid.
    const two = newSpace().getTable(DeepTwo) as AtscriptDbTable;
    vi.spyOn(two, "getValidator").mockReturnValue({
      validate: () => {
        throw new DbError("INVALID_QUERY", [], "Refused as a whole");
      },
      errors: [],
    } as never);
    expect(await two.validateRows([{ name: "a" }])).toEqual([
      { index: 0, path: "", message: "Refused as a whole", code: "INVALID_QUERY" },
    ]);
  });

  it("reports the offending field path in the error", async () => {
    const space = newSpace();
    const zero = space.getTable(DeepZero) as AtscriptDbTable;
    try {
      await zero.insertMany([{ name: "a" }, { name: "b", children: [{ title: "x" }] }]);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DepthLimitExceededError);
      const e = err as DepthLimitExceededError;
      expect(e.field).toBe("[1].children");
      expect(e.declared).toBe(0);
      expect(e.actual).toBe(1);
    }
  });

  // ── Regression: null / non-object payloads must produce ValidatorError ──
  // (previously crashed with TypeError in `_enforceDeclaredInsertDepth`).
  it("rejects null insert payload with ValidatorError (regression)", async () => {
    const space = newSpace();
    const zero = space.getTable(DeepZero) as AtscriptDbTable;
    await expect(zero.insertOne(null as unknown as Record<string, unknown>)).rejects.toBeInstanceOf(
      ValidatorError,
    );
  });

  it("rejects non-object batch items with ValidatorError and batch index prefix", async () => {
    const space = newSpace();
    const zero = space.getTable(DeepZero) as AtscriptDbTable;
    try {
      await zero.insertMany([{ name: "ok" }, "nope" as unknown as Record<string, unknown>]);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ValidatorError);
      const e = err as ValidatorError;
      expect(e.errors[0]?.path.startsWith("[1]")).toBe(true);
    }
  });

  // ── Depth gate must also apply to replace ──
  it("rejects nested children on bulkReplace when @db.depth.limit 0", async () => {
    const space = newSpace();
    const zero = space.getTable(DeepZero) as AtscriptDbTable;
    await expect(
      zero.bulkReplace([{ id: 1, name: "a", children: [{ title: "x" }] }]),
    ).rejects.toBeInstanceOf(DepthLimitExceededError);
  });

  // ── Depth gate must also apply to patch (nav $insert op) ──
  it("rejects nested $insert on bulkUpdate when @db.depth.limit 0", async () => {
    const space = newSpace();
    const zero = space.getTable(DeepZero) as AtscriptDbTable;
    await expect(
      zero.bulkUpdate([{ id: 1, children: { $insert: [{ title: "x" }] } }]),
    ).rejects.toBeInstanceOf(DepthLimitExceededError);
  });

  it("accepts one-level $insert on bulkUpdate when @db.depth.limit 2", async () => {
    const space = newSpace();
    const two = space.getTable(DeepTwo) as AtscriptDbTable;
    const p = two.bulkUpdate([{ id: 1, children: { $insert: [{ title: "x" }] } }]);
    await expect(p).resolves.toBeDefined();
  });

  it("rejects three-level nested $insert on bulkUpdate when @db.depth.limit 2", async () => {
    const space = newSpace();
    const two = space.getTable(DeepTwo) as AtscriptDbTable;
    try {
      await two.bulkUpdate([
        {
          id: 1,
          children: {
            $insert: [
              {
                title: "x",
                grandchildren: {
                  $insert: [
                    {
                      label: "y",
                      greatgrandchildren: { $insert: [{ tag: "z" }] },
                    },
                  ],
                },
              },
            ],
          },
        },
      ]);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DepthLimitExceededError);
      const e = err as DepthLimitExceededError;
      expect(e.declared).toBe(2);
      expect(e.actual).toBe(3);
    }
  });

  it("checks a self-referencing FROM chain at every depth", async () => {
    const space = newSpace();
    const tree = space.getTable(DeepTree) as AtscriptDbTable;
    await expect(
      tree.insertOne({ label: "a", children: [{ label: "b", children: [{ label: "c" }] }] }),
    ).resolves.toBeDefined();
    try {
      await tree.insertOne({
        label: "a",
        children: [{ label: "b", children: [{ label: "c", children: [{ label: "d" }] }] }],
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DepthLimitExceededError);
      const e = err as DepthLimitExceededError;
      expect(e.declared).toBe(2);
      expect(e.actual).toBe(3);
      expect(e.field).toBe("children[0].children[0].children");
    }
  });

  it("counts the FROM hops nested in $update items", async () => {
    const space = newSpace();
    const two = space.getTable(DeepTwo) as AtscriptDbTable;
    const update = (grandchild: Record<string, unknown>) =>
      two.bulkUpdate([
        { id: 1, children: { $update: [{ id: 5, grandchildren: { $insert: [grandchild] } }] } },
      ]);
    await expect(update({ label: "y" })).resolves.toBeDefined();
    await expect(
      update({ label: "y", greatgrandchildren: { $insert: [{ tag: "z" }] } }),
    ).rejects.toMatchObject({ declared: 2, actual: 3 });
  });

  // ── maxDepth overflow (since 0.1.199): the gate's coded error, never a plain Error ──
  it("nested data past maxDepth is DEPTH_EXCEEDED (a DbError, HTTP 400)", async () => {
    const two = newSpace().getTable(DeepTwo) as AtscriptDbTable;
    const error = (await two
      .insertOne({ name: "a", children: [{ title: "x" }] }, { maxDepth: 0 })
      .catch((e: unknown) => e)) as DepthLimitExceededError;
    expect(error).toBeInstanceOf(DepthLimitExceededError);
    expect(error).toMatchObject({
      code: "DEPTH_EXCEEDED",
      field: "children",
      declared: 0,
      actual: 1,
    });
    expect(error.message).toBe(
      "Nested data in 'children' exceeds maxDepth (0). Increase maxDepth or strip nested data before writing.",
    );
    // a level below the root: refused before any write, the path names the relations
    const deeper = (await two
      .insertOne(
        { name: "a", children: [{ title: "x", grandchildren: [{ label: "y" }] }] },
        { maxDepth: 1 },
      )
      .catch((e: unknown) => e)) as DbError;
    expect(deeper).toBeInstanceOf(DbError);
    expect(deeper.code).toBe("DEPTH_EXCEEDED");
    expect(deeper.errors[0]?.path).toBe("children.grandchildren");
    expect(await two.count({ filter: {} })).toBe(0);
  });

  // ── M:N (since 0.1.199): an entry that creates or changes a target row is
  // a level; an entry that only links (or unlinks) an existing row by key is not.
  describe("@db.rel.via entries", () => {
    const depthRefusals = async (
      type: unknown,
      mode: "insert" | "replace" | "patch",
      row: Record<string, unknown>,
    ) =>
      (await (newSpace().getTable(type as never) as AtscriptDbTable).validateRows([row], mode)).map(
        (e) => (e.code === "DEPTH_EXCEEDED" ? e.path : `${e.code}:${e.path}`),
      );

    it.each([
      ["insert", [{ label: "new" }], ["tags"]],
      ["insert", [{ id: 1 }], []],
      ["insert", [{ id: 1, label: "not written" }], []],
      ["insert", [], []],
      ["replace", [{ label: "new" }], ["tags"]],
      ["replace", [{ id: 1, label: "renamed" }], ["tags"]],
      ["replace", [{ id: 1 }], []],
      ["patch", { $insert: [{ label: "new" }] }, ["tags"]],
      ["patch", { $insert: [{ id: 1 }] }, []],
      ["patch", { $remove: [{ id: 1 }] }, []],
      ["patch", { $replace: [{ id: 1 }] }, []],
      ["patch", { $replace: [{ id: 1, label: "renamed" }] }, ["tags"]],
      ["patch", { $update: [{ id: 1, label: "renamed" }] }, ["tags"]],
      ["patch", { $upsert: [{ id: 1, label: "renamed" }] }, ["tags"]],
      ["patch", { $upsert: [{ label: "new" }] }, ["tags"]],
      ["patch", { $remove: [{ id: 1 }], $insert: [{ id: 2 }, { label: "new" }] }, ["tags"]],
    ] as const)("limit 0, %s %j → %j", async (mode, tags, expected) => {
      expect(await depthRefusals(DeepVia, mode, { id: 1, name: "a", tags })).toEqual(expected);
    });

    it("limit 1: one created level passes, a level below it is counted", async () => {
      expect(await depthRefusals(DeepViaOne, "insert", row({ tags: [{ label: "new" }] }))).toEqual(
        [],
      );
      expect(
        await depthRefusals(
          DeepViaOne,
          "insert",
          row({ tags: [{ label: "new", notes: [{ body: "n" }] }] }),
        ),
      ).toEqual(["tags[0].notes"]);
      expect(
        await depthRefusals(
          DeepViaOne,
          "patch",
          row({ tags: { $update: [{ id: 1, notes: { $insert: [{ body: "n" }] } }] } }),
        ),
      ).toEqual(["tags.$update[0].notes"]);
    });

    it("limit 1: a FROM → VIA chain counts both levels unless the entries only link", async () => {
      expect(await depthRefusals(DeepViaOne, "insert", commentRow([{ label: "new" }]))).toEqual([
        "comments[0].tags",
      ]);
      expect(await depthRefusals(DeepViaOne, "insert", commentRow([{ id: 1 }]))).toEqual([]);
      expect(
        await depthRefusals(DeepViaOne, "replace", commentRow([{ id: 1, label: "x" }])),
      ).toEqual(["comments[0].tags"]);
    });

    it("a created M:N row is validated as a row where the gate counts it; a link is not", async () => {
      expect(await depthRefusals(DeepViaOne, "insert", { name: "a", tags: [{}] })).toEqual([
        "TYPE:tags.0.label",
      ]);
      expect(await depthRefusals(DeepViaOne, "insert", { name: "a", tags: [{ id: 1 }] })).toEqual(
        [],
      );
    });
  });
});
