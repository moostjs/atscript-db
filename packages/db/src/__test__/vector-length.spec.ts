import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { DbSpace } from "../index";
import { MockAdapter, prepareFixtures } from "./test-utils";

// A vector has the length of its `@db.search.vector`: checked before any adapter sees it, so
// every store answers alike.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/vector-snapshot.as");
});

function docs() {
  const adapter = new MockAdapter();
  const search = vi.spyOn(adapter, "vectorSearch").mockResolvedValue([]);
  const counted = vi
    .spyOn(adapter, "vectorSearchWithCount")
    .mockResolvedValue({ data: [], count: 0 });
  const table = new DbSpace(() => adapter).getTable(fx.VsDoc) as any;
  return { adapter, table, searches: () => search.mock.calls.length + counted.mock.calls.length };
}

const refused = (name: string, expected: number, actual: number) => ({
  code: "INVALID_QUERY",
  errors: [
    {
      path: "$vector",
      message: `The vector index "${name}" takes ${expected} numbers, got ${actual}`,
    },
  ],
});

describe("vector length", () => {
  it("a stored vector of another length is a validation error of its field", async () => {
    const { table, adapter } = docs();
    const row = { id: 1, embedding: [1, 2, 3], small: [1], tenant: "t", lang: "en" };
    const errors = [{ path: "small", code: "VECTOR_LENGTH", params: { expected: 2, actual: 1 } }];
    await expect(table.insertOne(row)).rejects.toMatchObject({ errors });
    await expect(table.updateOne({ id: 1, small: [1] })).rejects.toMatchObject({ errors });
    expect(adapter.calls).toEqual([]);
    await table.insertOne({ ...row, small: [1, 2] });
  });

  it("a query vector of another length is INVALID_QUERY, by the index it searches", async () => {
    const { table, searches } = docs();
    await expect(table.vectorSearch([1, 2])).rejects.toMatchObject(refused("main", 3, 2));
    await expect(table.vectorSearch("small", [1, 2, 3])).rejects.toMatchObject(
      refused("small", 2, 3),
    );
    await expect(table.vectorSearchWithCount("main", [])).rejects.toMatchObject(
      refused("main", 3, 0),
    );
    expect(searches()).toBe(0);
    await table.vectorSearch([1, 2, 3]);
    await table.vectorSearchWithCount("small", [1, 2]);
    // (an unknown index is the adapter's answer)
    await table.vectorSearch("nope", [1]);
    expect(searches()).toBe(3);
  });
});
