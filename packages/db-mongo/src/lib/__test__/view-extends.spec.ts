import { describe, it, expect, beforeAll } from "vite-plus/test";

import type { MongoAdapter } from "../mongo-adapter";
import { createTestSpace, prepareFixtures } from "./test-utils";

// A view has no indexes (since 0.1.205): the Atlas Search annotations
// (`@db.mongo.search.*`) on the fields a thin view inherits from its entry
// (`extends`) stay the table's — the core scans a view's fields without any
// index / search-index annotation, the adapter's own included.

const mongo = createTestSpace();

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-extends.as");
});

const adapterFor = (type: any) => mongo.getAdapter(type) as unknown as MongoAdapter;

describe("MongoDB thin views — search indexes", () => {
  it("the Atlas Search fields a view inherits register no search index on the view", () => {
    const table = adapterFor(fx.MxArticle);
    expect(table.getSearchIndexes().length).toBeGreaterThan(0);
    expect(table.isSearchable()).toBe(true);

    const view = adapterFor(fx.MxArticleRow);
    expect(view.getSearchIndexes()).toEqual([]);
    expect(view.isSearchable()).toBe(false);
  });
});
