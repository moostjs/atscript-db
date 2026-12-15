import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace } from "../table/db-space";
import { AtscriptDbTable } from "../table/db-table";
import type { TDbNativePatchItem, TDbUpdateResult } from "../types";
import { MockAdapter, prepareFixtures } from "./test-utils";

// `bulkUpdate` on a native-patch adapter with `nativePatchBatch`: the row
// patches of a call that needs no per-row match result go to the adapter
// together, each item what `nativePatch` gets for its row. Nested relation
// data, a `check` or a single row keep the per-row `nativePatch`.

let fx: Record<string, any>;
let rel: Record<string, any>;
let author: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/version-tables.as");
  rel = await import("./fixtures/test-relations.as");
  author = await import("./fixtures/rel-author.as");
});

/** Native patch per row: every row matches. */
class NativeAdapter extends MockAdapter {
  override supportsNativePatch(): boolean {
    return true;
  }
  override async nativePatch(...args: any[]): Promise<TDbUpdateResult> {
    this.record("nativePatch", ...args);
    return { matchedCount: 1, modifiedCount: 1 };
  }
}

/** Plus the batch hook: every item matches, the first one writes nothing new. */
class BatchAdapter extends NativeAdapter {
  async nativePatchBatch(items: readonly TDbNativePatchItem[]): Promise<TDbUpdateResult> {
    this.record("nativePatchBatch", items);
    return { matchedCount: items.length, modifiedCount: items.length - 1 };
  }
}

const methods = (adapter: MockAdapter) => adapter.calls.map((c) => c.method);
const callsOf = (adapter: MockAdapter, method: string) =>
  adapter.calls.filter((c) => c.method === method);

function users(adapter: MockAdapter) {
  const table = new AtscriptDbTable(fx.VersionedUser, adapter);
  adapter.store.set(table.tableName, [
    { id: 1, name: "A", version: 0 },
    { id: 2, name: "B", version: 3 },
    { id: 3, name: "C", version: 0 },
  ]);
  return table;
}

const patches = () => [
  { id: 1, name: "A2" },
  { id: 2, name: "B2", $cas: { version: 3 } },
  { id: 3, name: "C2" },
];

describe("bulkUpdate with nativePatchBatch", () => {
  it("sends the rows in one batch, each item what nativePatch gets, and answers its totals", async () => {
    const batched = new BatchAdapter();
    const result = await users(batched).bulkUpdate(patches() as any);
    expect(methods(batched)).toEqual(["nativePatchBatch"]);
    expect(result).toEqual({ matchedCount: 3, modifiedCount: 2 });

    const perRow = new NativeAdapter();
    await users(perRow).bulkUpdate(patches() as any);
    const expected = callsOf(perRow, "nativePatch").map(
      ({ args: [filter, patch, ops, expectedVersion, opts] }) => ({
        filter,
        patch,
        ops,
        expectedVersion,
        opts,
      }),
    );
    expect(expected).toHaveLength(3);
    expect(callsOf(batched, "nativePatchBatch")[0]!.args[0]).toEqual(expected);
  });

  it("an empty-patch row is looked up after the patches before it; the counts add up", async () => {
    const adapter = new BatchAdapter();
    const result = await users(adapter).bulkUpdate([
      { id: 1, name: "A2" },
      { id: 2, name: "B2" },
      { id: 3 }, // nothing to write: counted
      { id: 404 }, // counted, missing
      { id: 1, name: "A3" },
    ] as any);
    expect(methods(adapter)).toEqual(["nativePatchBatch", "count", "count", "nativePatchBatch"]);
    const [first, second] = callsOf(adapter, "nativePatchBatch").map((c) => c.args[0]);
    expect(first.map((item: TDbNativePatchItem) => item.patch)).toEqual([
      { name: "A2" },
      { name: "B2" },
    ]);
    expect(second.map((item: TDbNativePatchItem) => item.patch)).toEqual([{ name: "A3" }]);
    // batches: 2 + 1 matched, 1 + 0 modified; counts: 1 of 2 rows found
    expect(result).toEqual({ matchedCount: 4, modifiedCount: 1 });
  });

  it("patches row by row when the call needs each row's match: check, one row", async () => {
    const checked = new BatchAdapter();
    let written: unknown;
    await users(checked).bulkUpdate(patches() as any, {
      check: (ctx) => {
        written = ctx.filters;
      },
    });
    expect(callsOf(checked, "nativePatch")).toHaveLength(3);
    expect(callsOf(checked, "nativePatchBatch")).toEqual([]);
    expect(written).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

    const single = new BatchAdapter();
    expect(await users(single).bulkUpdate([{ id: 1, name: "A2" }] as any)).toEqual({
      matchedCount: 1,
      modifiedCount: 1,
    });
    expect(methods(single)).toEqual(["nativePatch"]);
  });

  it("patches row by row when a row carries nested relation data", async () => {
    const space = new DbSpace(() => new BatchAdapter());
    const posts = space.getTable(rel.Post) as AtscriptDbTable;
    const authors = space.getTable(author.Author) as AtscriptDbTable;
    const postAdapter = posts.getAdapter() as BatchAdapter;
    postAdapter.store.set("posts", [
      { id: 1, title: "t1", status: "draft", authorId: 5 },
      { id: 2, title: "t2", status: "draft", authorId: 5 },
    ]);
    (authors.getAdapter() as BatchAdapter).store.set("authors", [{ id: 5, name: "old" }]);

    await posts.bulkUpdate([
      { id: 1, title: "x", author: { name: "new" } },
      { id: 2, title: "y" },
    ] as any);
    expect(callsOf(postAdapter, "nativePatch").map((c) => c.args[0])).toEqual([
      { id: 1 },
      { id: 2 },
    ]);
    expect(callsOf(postAdapter, "nativePatchBatch")).toEqual([]);
    expect(callsOf(authors.getAdapter() as BatchAdapter, "nativePatch")).toHaveLength(1);
  });

  it("an adapter without native patch support never gets the batch", async () => {
    class PlainBatchAdapter extends BatchAdapter {
      override supportsNativePatch(): boolean {
        return false;
      }
    }
    const adapter = new PlainBatchAdapter();
    await users(adapter).bulkUpdate([
      { id: 1, name: "A2" },
      { id: 2, name: "B2" },
    ] as any);
    expect(methods(adapter)).toEqual(["updateOne", "updateOne"]);
  });
});
