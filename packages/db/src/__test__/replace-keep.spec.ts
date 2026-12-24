import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace } from "../table/db-space";
import { MockAdapter, prepareFixtures } from "./test-utils";

// The `keep` option of a replace: what the adapter gets. The stored rows are
// checked per adapter (`replace-keep-cases.ts`).

class KeepingAdapter extends MockAdapter {
  override supportsReplaceKeep(): boolean {
    return true;
  }
  override replaceOne(...args: any[]): Promise<{ matchedCount: number; modifiedCount: number }> {
    this.record("replaceOne", ...args);
    return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
  }
}

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/writable-lifecycle.as");
});

function setup<A extends MockAdapter>(create: () => A) {
  let adapter!: A;
  const space = new DbSpace(() => (adapter = create()));
  return { orders: space.getTable(fx.WlOrder) as any, adapter: () => adapter };
}

const replaces = (adapter: MockAdapter) => adapter.calls.filter((c) => c.method === "replaceOne");

describe("replace with `keep`: the adapter", () => {
  it("one that cannot keep a field refuses the replace before it writes", async () => {
    const { orders, adapter } = setup(() => new MockAdapter());
    const write = orders.replaceOne({ id: 1, approvedAt: 1 }, { keep: ["title"] });
    await expect(write).rejects.toMatchObject({ code: "NOT_SUPPORTED" });
    await expect(write).rejects.toThrow(/use an update \(PATCH\) instead of a replace/);
    expect(replaces(adapter())).toEqual([]);
    // Nothing to keep: a plain replace.
    await orders.replaceOne(
      { id: 1, approvedAt: 1, title: "t" },
      { keep: ["id", "orderType", "address.city"] },
    );
    expect(replaces(adapter())).toHaveLength(1);
  });

  it("one that can gets the columns the row leaves out, and none it carries", async () => {
    const { orders, adapter } = setup(() => new KeepingAdapter());
    await orders.replaceOne({ id: 1, approvedAt: 1 }, { keep: ["title"] });
    await orders.replaceOne({ id: 1, approvedAt: 1, title: "t" }, { keep: ["title"] });
    const [left, carried] = replaces(adapter()).map((c) => c.args);
    expect(left[1]).not.toHaveProperty("title");
    expect(left[3]).toEqual({ keep: ["title"] });
    expect(carried[1]).toMatchObject({ title: "t" });
    expect(carried).toHaveLength(3);
  });
});
