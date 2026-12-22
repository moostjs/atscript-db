import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace } from "../index";
import { computeTableHash, computeTableSnapshot } from "../schema/schema-hash";
import { MockAdapter, prepareFixtures } from "./test-utils";

// The definition of a vector index is part of the table's snapshot: a changed
// metric, dimension or filter field changes the hash, so sync looks at it.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/vector-snapshot.as");
});

const snapshotOf = (type: string) =>
  computeTableSnapshot(new DbSpace(() => new MockAdapter()).getTable(fx[type]));

describe("computeTableSnapshot — vector indexes", () => {
  it("lists each one by column, with its defaults and its physical filter columns", () => {
    expect(snapshotOf("VsDoc").vectors).toEqual([
      {
        column: "emb",
        indexName: "main",
        dimensions: 3,
        similarity: "euclidean",
        filter: ["lang", "tenant_id"],
      },
      {
        column: "small",
        indexName: "small",
        dimensions: 2,
        similarity: "cosine",
        filter: ["lang"],
      },
    ]);
  });

  it("is absent for a table without a vector field", () => {
    expect("vectors" in snapshotOf("VsPlain")).toBe(false);
  });

  it("a changed metric, dimension or filter changes the hash", () => {
    const snapshot = snapshotOf("VsDoc");
    const [main, small] = snapshot.vectors!;
    const hashes = [
      main!,
      { ...main!, similarity: "cosine" },
      { ...main!, dimensions: 4 },
      { ...main!, filter: ["lang"] },
    ].map((changed) => computeTableHash({ ...snapshot, vectors: [changed, small!] }));
    expect(new Set(hashes).size).toBe(4);
  });
});
