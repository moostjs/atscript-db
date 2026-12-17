import { describe, it, expect } from "vite-plus/test";

import { expectDbError } from "./aggregate-levels-cases";

/**
 * The shared behaviour table of array-field filters on the adapters that
 * filter arrays (memory, MongoDB): an operator tests the ELEMENTS (some
 * element satisfies it), `$size` compares the length, a numeric string
 * compares as a number on a number array, and the core refuses what the
 * filter format cannot mean before the adapter runs.
 *
 * Fixture: an `AfRow` table (see each package's `fixtures/array-filters.as`)
 * with `id`, `region`, `tags?: string[]` and `scores?: number[]`.
 */

/** The rows of the table (insert with `insertMany`). */
export const AF_ROWS = [
  { id: 1, region: "N", tags: [], scores: [1, 9] },
  { id: 2, region: "N", tags: ["bug"], scores: [4] },
  { id: 3, region: "N", tags: ["bug", "ui"], scores: [] },
  { id: 4, region: "S" },
  { id: 5, region: "S", tags: null },
];

type TArrayTable = {
  findMany(query: never): Promise<unknown>;
  aggregate(query: never): Promise<unknown>;
};

/** The ids of the rows of `table` that `filter` matches, in id order. */
export async function filterIds(table: TArrayTable, filter: object): Promise<number[]> {
  const rows = (await table.findMany({
    filter,
    controls: { $sort: { id: 1 } },
  } as never)) as Array<{ id: number }>;
  return rows.map((r) => r.id);
}

/** Registers the shared cases against `table`. */
export function defineArrayFilterCases(label: string, table: () => TArrayTable): void {
  const ids = (filter: object) => filterIds(table(), filter);

  /** The core's refusal: `INVALID_QUERY` on `path`, its message matching `message`. */
  const refused = async (filter: object, path: string, message: RegExp) => {
    const error = await expectDbError(table().findMany({ filter } as never), "INVALID_QUERY");
    expect(error.errors[0]).toMatchObject({ path, message: expect.stringMatching(message) });
  };

  describe(`[${label}] array fields`, () => {
    it("$size matches an array of exactly that length; a missing or null field never matches", async () => {
      expect(await ids({ tags: { $size: 0 } })).toEqual([1]);
      expect(await ids({ tags: { $size: 1 } })).toEqual([2]);
      expect(await ids({ tags: { $size: 2 } })).toEqual([3]);
      expect(await ids({ tags: { $size: 3 } })).toEqual([]);
    });

    it("empty or missing is $exists: false OR $size: 0", async () => {
      expect(await ids({ $or: [{ tags: { $exists: false } }, { tags: { $size: 0 } }] })).toEqual([
        1, 4, 5,
      ]);
    });

    it("a range or $regex matches when SOME element does — each operator on its own", async () => {
      expect(await ids({ scores: { $gt: 5 } })).toEqual([1]);
      expect(await ids({ scores: { $lt: 5 } })).toEqual([1, 2]);
      // 9 > 2 and 1 < 8: no single element has to satisfy both (no $elemMatch)
      expect(await ids({ scores: { $gt: 2, $lt: 8 } })).toEqual([1, 2]);
      // an anchored pattern matches one element, not the array's joined text
      expect(await ids({ tags: { $regex: "^ui$" } })).toEqual([3]);
      expect(await ids({ tags: /^bug$/ })).toEqual([2, 3]);
    });

    it("a numeric string compares as a number on a number array, as on a number field", async () => {
      expect(await ids({ scores: "4" })).toEqual([2]);
      expect(await ids({ scores: { $in: ["4", "9"] } })).toEqual([1, 2]);
      expect(await ids({ scores: { $gt: "5" } })).toEqual([1]);
      expect(await ids({ scores: { $ne: "4" } })).toEqual([1, 3, 4, 5]);
      // the length stays a length
      expect(await ids({ scores: { $size: 2, $lte: "1" } })).toEqual([1]);
    });

    it("a conditional aggregate ($where) compares a number array's numeric string as a number", async () => {
      // `$size` and element tests in `$where`: ARRAY_WHERES (aggregate-levels-cases)
      const rows = await table().aggregate({
        filter: {},
        controls: {
          $groupBy: ["region"],
          $select: [
            "region",
            { $fn: "count", $field: "*", $where: { scores: { $gt: "5" } }, $as: "high" },
          ],
          $sort: { region: 1 },
        },
      } as never);
      expect(rows).toEqual([
        { region: "N", high: 1 },
        { region: "S", high: 0 },
      ]);
    });

    it("the core refuses what the filter format cannot mean, before the adapter runs", async () => {
      // an array field compares by element: never a whole array
      const element = /compare an element, not the whole array/;
      await refused({ tags: { $eq: ["bug"] } }, "tags", element);
      await refused({ tags: { $ne: [] } }, "tags", element);
      await refused({ tags: { $in: [["bug"]] } }, "tags", element);
      // a comparand is never a list on a scalar, nor a field's bare value
      await refused({ tags: ["bug"] }, "tags", /use \$in/);
      await refused({ region: ["N", "S"] }, "region", /use \$in/);
      await refused({ region: { $eq: ["N"] } }, "region", /use \$in/);
      await refused({ region: { $in: [["N"]] } }, "region", /use \$in/);
      // an operator map holds operators only (MongoDB would read embedded-document equality)
      await refused({ region: { city: "N" } }, "region", /dot path \("region\.city"\)/);
      // the field operators are a closed set
      await refused({ tags: { $all: ["bug"] } }, "tags", /Unknown filter operator "\$all"/);
      await refused(
        { tags: { $elemMatch: { $eq: "bug" } } },
        "tags",
        /Unknown filter operator "\$elemMatch"/,
      );
      await refused({ region: { $not: { $eq: "N" } } }, "region", /operator "\$not"/);
      // `$size` is an array field's, and MongoDB reads a length as a 32-bit integer
      await refused({ region: { $size: 1 } }, "region", /\(\$size\): needs an array field/);
      await refused({ tags: { $size: 2 ** 31 } }, "tags", /expected an array length/);
    });
  });
}
