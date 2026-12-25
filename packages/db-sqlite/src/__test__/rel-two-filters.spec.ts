import { beforeAll, expect, it } from "vite-plus/test";

import { createAdapter } from "../index";
import { prepareFixtures } from "./test-utils";

// WHY: `comments` next to `visibleComments` (docs: Filtering a relation) is the reason a relation
// can carry a filter; one key does not make them duplicates.

let fx: any;
beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/rel-two-filters.as");
});

it("two relations over one key load, filter and write on their own", async () => {
  const space = createAdapter(":memory:");
  const posts = space.getTable(fx.RtPost) as any;
  const comments = space.getTable(fx.RtComment) as any;
  await posts.ensureTable();
  await comments.ensureTable();
  await posts.insertOne({
    id: 1,
    title: "draft",
    comments: [
      { id: 1, visible: true },
      { id: 2, visible: false },
    ],
  });
  await posts.insertOne({ id: 2, title: "live", comments: [{ id: 3, visible: false }] });

  const ids = (rows: any[]) => rows.map((r) => r.id);
  const [first] = await posts.findMany({
    filter: { id: 1 },
    controls: { $with: [{ name: "comments" }, { name: "visibleComments" }] },
  });
  expect(ids(first.comments)).toEqual([1, 2]);
  expect(ids(first.visibleComments)).toEqual([1]);
  expect(
    ids(await posts.findMany({ filter: { visibleComments: { $some: {} } }, controls: {} })),
  ).toEqual([1]);

  const loaded = await comments.findMany({
    filter: {},
    controls: { $sort: { id: 1 }, $with: [{ name: "post" }, { name: "livePost" }] },
  });
  expect(loaded.map((c: any) => [c.post.id, c.livePost?.id ?? null])).toEqual([
    [1, null],
    [1, null],
    [2, 2],
  ]);

  await posts.updateOne({ id: 2, visibleComments: { $insert: [{ id: 4, visible: true }] } });
  expect(ids(await comments.findMany({ filter: { postId: 2 }, controls: {} }))).toEqual([3, 4]);
});
