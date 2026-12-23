import { describe, expect, it } from "vite-plus/test";

import { syncIndexesImpl } from "../mongo-schema-sync";

// WHY: hosted Atlas replaces a vector definition in place, other servers refuse
// that with an error meant for text indexes. The sync must get the new
// definition in either way, or every search on the changed index fails.

const NAME = "atscript__vector__about";
const vector = (path: string) => [{ type: "vector", path, numDimensions: 3, similarity: "cosine" }];

function sync(update: () => Promise<void>) {
  const calls: string[] = [];
  const host = {
    ensureCollectionExists: async () => {},
    _table: { indexes: new Map() },
    collection: {
      listIndexes: () => ({ toArray: async () => [] }),
      listSearchIndexes: () => ({
        toArray: async () => [
          { name: NAME, status: "READY", latestDefinition: { fields: vector("about") } },
        ],
      }),
      updateSearchIndex: async (name: string) => {
        calls.push(`update ${name}`);
        await update();
      },
      dropSearchIndex: async (name: string) => void calls.push(`drop ${name}`),
      createSearchIndex: async (index: { name: string; type: string; definition: any }) =>
        void calls.push(`create ${index.name} ${index.type} ${index.definition.fields[0].path}`),
    },
    _mongoIndexes: new Map([
      [
        NAME,
        {
          key: NAME,
          name: "about",
          type: "vector",
          definition: { fields: vector("about_vector") },
        },
      ],
    ]),
    _log: () => {},
  } as any;
  return { calls, done: syncIndexesImpl(host) };
}

describe("a changed vector index", () => {
  it("is updated in place where the server can", async () => {
    const { calls, done } = sync(async () => {});
    expect(await done).toEqual([{ name: NAME, action: "rebuild" }]);
    expect(calls).toEqual([`update ${NAME}`]);
  });

  it("is dropped and created again where the server updates text indexes only", async () => {
    const { calls, done } = sync(async () => {
      throw new Error('"mappings" is required');
    });
    expect(await done).toEqual([{ name: NAME, action: "rebuild" }]);
    expect(calls).toEqual([
      `update ${NAME}`,
      `drop ${NAME}`,
      `create ${NAME} vectorSearch about_vector`,
    ]);
  });

  it("stays as it is when the update fails for another reason", async () => {
    const { calls, done } = sync(async () => {
      throw new Error("not authorized");
    });
    await expect(done).rejects.toThrow(/not authorized/);
    expect(calls).toEqual([`update ${NAME}`]);
  });
});
