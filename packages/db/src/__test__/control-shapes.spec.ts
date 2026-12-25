import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace } from "../table/db-space";
import { MockAdapter, prepareFixtures } from "./test-utils";

// WHY: from plain JavaScript a `$sort` or `$with` of another form reached the engine, which failed
// raw on it or sorted upwards.
describe("the shape of $sort and $with", () => {
  let tasks: any;
  beforeAll(async () => {
    await prepareFixtures();
    const { Task } = await import("./fixtures/rel-task.as");
    tasks = new DbSpace(() => new MockAdapter()).getTable(Task);
  });

  const refused = (controls: Record<string, unknown>, path: string, message: string) =>
    expect(tasks.findMany({ controls }), JSON.stringify(controls)).rejects.toMatchObject({
      code: "INVALID_QUERY",
      errors: [{ path, message }],
    });

  it("$sort is an object of 1 and -1", async () => {
    const message = "$sort must be an object of fields with 1 or -1, e.g. { name: 1 }";
    for (const $sort of ["id", ["id"], [{ id: 1 }], { id: 2 }, { id: "asc" }, 1]) {
      await refused({ $sort }, "$sort", message);
    }
    const grouped = { $groupBy: ["title"], $select: ["title"] };
    await expect(
      tasks.aggregate({ controls: { ...grouped, $sort: { title: 2 } } }),
    ).rejects.toMatchObject({ errors: [{ path: "$sort", message }] });
    await tasks.findMany({ controls: { $sort: { id: -1 } } });
    await tasks.findMany({ controls: { $sort: undefined } });
  });

  it("$with is a list of relation names or { name } entries", async () => {
    const message = '$with must be a list of relations, e.g. ["author"] or [{ name: "author" }]';
    for (const $with of ["project", { project: true }, [1], [{}], [{ relation: "project" }]]) {
      await refused({ $with }, "$with", message);
    }
    await tasks.findMany({ controls: { $with: [] } });
  });
});
