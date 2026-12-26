import { beforeEach, describe, expect, it } from "vite-plus/test";

/**
 * `$inc` / `$dec` / `$mul` on a field with limits (`@expect.min` and the like)
 * for a table built from `fixtures/op-limits.as` (of each adapter): the result
 * is checked in the database, in the statement that writes it.
 */
export interface TOpLimitsWorld {
  /** The table of `OlCounter`: it exists, its rows are written by the cases. */
  table: () => any;
  /** Whether a refused write takes back the rows it changed before (a real transaction). */
  rollsBack: boolean;
}

const counter = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  code: `c${id}`,
  group: "a",
  hours: 20,
  free: 20,
  tags: ["x"],
  ...over,
});

/** What a write rejects with; fails when it resolves. */
async function refusal(write: Promise<unknown>): Promise<any> {
  return write.then(
    (result) => {
      throw new Error(`expected a refusal, got ${JSON.stringify(result)}`);
    },
    (error: unknown) => error,
  );
}

const ONE = { matchedCount: 1, modifiedCount: 1 };
const NONE = { matchedCount: 0, modifiedCount: 0 };

export function defineOpLimitsCases({ table: t, rollsBack }: TOpLimitsWorld): void {
  const row = (id: number) => t().findById(id);
  const column = async (field: string) =>
    (
      (await t().findMany({ filter: {}, controls: { $sort: { id: 1 } } })) as Array<
        Record<string, unknown>
      >
    ).map((r) => r[field] ?? null);
  const hours = () => column("hours");
  /**
   * The operator is refused where the value it would store is: same path, same
   * limit, same own text. The result itself is not told.
   */
  const refusedLike = async (write: Promise<unknown>, plain: Record<string, unknown>) => {
    const error = await refusal(write);
    const expected = await refusal(t().updateOne(plain));
    expect(error.name).toBe("Validation Error");
    expect(error.errors).toHaveLength(expected.errors.length);
    for (const [i, { path, code, params, custom, message }] of expected.errors.entries()) {
      const { actual, ...limit } = params;
      expect(actual).toBeTypeOf("number");
      expect(error.errors[i]).toMatchObject({ path, code: `FIELD_OP_${code}` });
      expect(error.errors[i].params).toEqual(limit);
      expect(error.errors[i].message).toMatch(custom ? message : /^The result must be /);
    }
    return error;
  };

  beforeEach(async () => {
    await t().deleteMany({});
  });

  describe("one row", () => {
    it("a result past a limit is refused with the limit, and nothing is written", async () => {
      await t().insertOne(counter(1));
      const error = await refusedLike(t().updateOne({ id: 1, hours: { $inc: 21 }, free: 1 }), {
        id: 1,
        hours: 41,
      });
      expect(error.errors).toMatchObject([
        { path: "hours", code: "FIELD_OP_MAX", params: { max: 40 } },
      ]);
      await refusedLike(t().updateOne({ id: 1, hours: { $dec: 21 } }), { id: 1, hours: -1 });
      await refusedLike(t().updateOne({ id: 1, hours: { $mul: 3 } }), { id: 1, hours: 60 });
      await refusedLike(t().updateOne({ id: 1, hours: { $mul: -1 } }), { id: 1, hours: -20 });
      expect(await row(1)).toMatchObject({ hours: 20, free: 20, version: 0 });
    });

    it("a result on the limit is stored", async () => {
      await t().insertOne(counter(1));
      expect(await t().updateOne({ id: 1, hours: { $inc: 20 } })).toEqual(ONE);
      expect(await row(1)).toMatchObject({ hours: 40, version: 1 });
      expect(await t().updateOne({ id: 1, hours: { $dec: 40 } })).toEqual(ONE);
      expect((await row(1)).hours).toBe(0);
      expect(await t().updateOne({ id: 1, hours: { $mul: 0 } })).toEqual(ONE);
      expect((await row(1)).hours).toBe(0);
    });

    it("a missing row is a missing row, by any key", async () => {
      expect(await t().updateOne({ id: 9, hours: { $inc: 99 } })).toEqual(NONE);
      expect(await t().updateOne({ code: "no", hours: { $inc: 1 } })).toEqual(NONE);
    });

    it("a row named by a unique field", async () => {
      await t().insertOne(counter(1));
      await refusedLike(t().updateOne({ code: "c1", hours: { $inc: 21 } }), { id: 1, hours: 41 });
      expect(await t().updateOne({ code: "c1", hours: { $inc: 20 } })).toEqual(ONE);
      expect(await hours()).toEqual([40]);
    });

    it("$cas: a stale version is a stale version, whatever the result", async () => {
      await t().insertOne(counter(1));
      const patch = (version: number, by: number) => ({
        id: 1,
        hours: { $inc: by },
        $cas: { version },
      });
      expect(await t().updateOne(patch(7, 99))).toEqual(NONE);
      expect(await t().updateOne(patch(7, 1))).toEqual(NONE);
      await refusedLike(t().updateOne(patch(0, 99)), { id: 1, hours: 119 });
      expect(await t().updateOne(patch(0, 1))).toEqual(ONE);
      expect(await row(1)).toMatchObject({ hours: 21, version: 1 });
    });

    it("fractions, exclusive limits, a renamed column, an own text", async () => {
      await t().insertOne(counter(1, { share: 0.1, open: 5, small: 32_000, maybe: 10 }));
      expect(await t().updateOne({ id: 1, share: { $inc: 0.9 } })).toEqual(ONE);
      expect((await row(1)).share).toBe(1);
      await refusedLike(t().updateOne({ id: 1, share: { $inc: 0.5 } }), { id: 1, share: 1.5 });
      await refusedLike(t().updateOne({ id: 1, open: { $inc: 5 } }), { id: 1, open: 10 });
      await refusedLike(t().updateOne({ id: 1, open: { $dec: 5 } }), { id: 1, open: 0 });
      expect(await t().updateOne({ id: 1, open: { $mul: 1.5 } })).toEqual(ONE);
      expect((await row(1)).open).toBe(7.5);
      await refusedLike(t().updateOne({ id: 1, small: { $inc: 100_000 } }), {
        id: 1,
        small: 132_000,
      });
      expect(await t().updateOne({ id: 1, small: { $dec: 64_000 } })).toEqual(ONE);
      expect((await row(1)).small).toBe(-32_000);
      const error = await refusedLike(t().updateOne({ id: 1, maybe: { $inc: 41 } }), {
        id: 1,
        maybe: 51,
      });
      expect(JSON.stringify(error.errors)).toContain("At most fifty");
    });

    it("a field in a merged object, and next to a list operator", async () => {
      await t().insertOne(counter(1, { stats: { stock: 3, note: "n" } }));
      await refusedLike(t().updateOne({ id: 1, stats: { stock: { $dec: 4 } } }), {
        id: 1,
        stats: { stock: -1 },
      });
      await refusedLike(
        t().updateOne({ id: 1, tags: { $insert: ["y"] }, stats: { stock: { $dec: 4 } } }),
        { id: 1, stats: { stock: -1 } },
      );
      expect(await row(1)).toMatchObject({ stats: { stock: 3, note: "n" }, tags: ["x"] });
      expect(
        await t().updateOne({ id: 1, tags: { $insert: ["y"] }, stats: { stock: { $dec: 3 } } }),
      ).toEqual(ONE);
      expect(await row(1)).toMatchObject({ stats: { stock: 0, note: "n" }, tags: ["x", "y"] });
    });

    it("an empty field counts as 0, for the limits too", async () => {
      await t().insertOne(counter(1));
      await refusedLike(t().updateOne({ id: 1, maybe: { $inc: 99 } }), { id: 1, maybe: 99 });
      await refusedLike(t().updateOne({ id: 1, open: { $mul: 2 } }), { id: 1, open: 0 });
      await refusedLike(t().updateOne({ id: 1, stats: { stock: { $dec: 1 } } }), {
        id: 1,
        stats: { stock: -1 },
      });
      expect(await row(1)).toMatchObject({ version: 0 });
      expect(
        await t().updateOne({
          id: 1,
          share: { $inc: 1 },
          small: { $dec: 5 },
          maybe: { $inc: 5 },
          open: { $inc: 5 },
        }),
      ).toEqual(ONE);
      expect(await row(1)).toMatchObject({ share: 1, small: -5, maybe: 5, open: 5 });
    });

    it("$mul: 0 is refused where 0 is, without a row", async () => {
      const error = await refusal(t().updateOne({ id: 9, open: { $mul: 0 } }));
      expect(error.errors).toMatchObject([{ path: "open", code: "EXCLUSIVE_MIN" }]);
    });

    it("calls at the same time never pass the limit together", async () => {
      for (const key of [{ id: 1 }, { code: "c1" }]) {
        await t().deleteMany({});
        await t().insertOne(counter(1, { hours: 0 }));
        const results = await Promise.all(
          Array.from({ length: 10 }, () =>
            t()
              .updateOne({ ...key, hours: { $inc: 10 } })
              .then(
                (r: { matchedCount: number }) => r.matchedCount,
                (e: { errors?: Array<{ code: string }> }) => e.errors?.[0]?.code,
              ),
          ),
        );
        expect(results.filter((r) => r === 1)).toHaveLength(4);
        expect(results.filter((r) => r === "FIELD_OP_MAX")).toHaveLength(6);
        expect(await hours()).toEqual([40]);
      }
    });
  });

  describe("bulkUpdate", () => {
    it("names the row, and takes the others back", async () => {
      await t().insertMany([counter(1), counter(2, { hours: 30 }), counter(3)]);
      const error = await refusal(
        t().bulkUpdate([
          { id: 1, hours: { $inc: 11 } },
          { id: 2, hours: { $inc: 11 } },
          { id: 3, hours: { $inc: 11 } },
        ]),
      );
      expect(error.errors).toMatchObject([
        { path: "[1].hours", code: "FIELD_OP_MAX", params: { max: 40 } },
      ]);
      expect(await hours()).toEqual(rollsBack ? [20, 30, 20] : [31, 30, 20]);
    });

    it("applies the rows in order, a missing one among them", async () => {
      await t().insertMany([counter(1), counter(2)]);
      expect(
        await t().bulkUpdate([
          { id: 1, free: 1 },
          { id: 1, hours: { $inc: 20 } },
          { id: 9, hours: { $inc: 20 } },
          { id: 1, hours: { $dec: 5 }, free: { $inc: 1 } },
          { id: 2, free: 7 },
        ]),
      ).toEqual({ matchedCount: 4, modifiedCount: 4 });
      expect(await row(1)).toMatchObject({ hours: 35, free: 2, version: 3 });
      expect(await row(2)).toMatchObject({ hours: 20, free: 7 });
    });
  });

  describe("updateMany", () => {
    beforeEach(async () => {
      await t().insertMany([
        counter(1),
        counter(2, { hours: 30 }),
        counter(3, { hours: 10 }),
        counter(4, { hours: 39, group: "b" }),
      ]);
    });

    it("one row past the limit refuses the call, and no row is written", async () => {
      const error = await refusal(t().updateMany({ group: "a" }, { hours: { $inc: 11 }, free: 1 }));
      expect(error.name).toBe("Validation Error");
      expect(error.errors).toMatchObject([
        { path: "hours", code: "FIELD_OP_MAX", params: { max: 40 } },
      ]);
      expect(await hours()).toEqual([20, 30, 10, 39]);
      expect((await row(1)).free).toBe(20);
    });

    it("writes every row when all stay inside", async () => {
      expect(await t().updateMany({ group: "a" }, { hours: { $inc: 10 } })).toEqual({
        matchedCount: 3,
        modifiedCount: 3,
      });
      expect(await hours()).toEqual([30, 40, 20, 39]);
      expect(await t().updateMany({}, { hours: { $mul: 0 } })).toMatchObject({ matchedCount: 4 });
      expect(await hours()).toEqual([0, 0, 0, 0]);
      expect(await t().updateMany({ group: "none" }, { hours: { $inc: 99 } })).toEqual(NONE);
    });

    it("empty fields count as 0, for the limits too", async () => {
      await t().updateOne({ id: 1, maybe: 10 });
      expect(await t().updateMany({}, { maybe: { $inc: 5 } })).toMatchObject({ matchedCount: 4 });
      expect(await column("maybe")).toEqual([15, 5, 5, 5]);
      await t().updateMany({ id: { $gt: 1 } }, { maybe: null });
      const error = await refusal(t().updateMany({ id: { $gt: 1 } }, { maybe: { $inc: 99 } }));
      expect(error.errors).toMatchObject([{ path: "maybe" }]);
      expect(await column("maybe")).toEqual([15, null, null, null]);
    });

    it("a filter on the changed field", async () => {
      expect(await t().updateMany({ hours: { $lte: 20 } }, { hours: { $inc: 20 } })).toMatchObject({
        matchedCount: 2,
      });
      expect(await hours()).toEqual([40, 30, 30, 39]);
    });

    it("with a limit: only the picked rows count", async () => {
      const pick = { limit: 2, sort: { hours: 1 } };
      expect(await t().updateMany({}, { hours: { $inc: 20 } }, pick)).toMatchObject({
        matchedCount: 2,
      });
      expect(await hours()).toEqual([40, 30, 30, 39]);
      const error = await refusal(
        t().updateMany({}, { hours: { $inc: 1 } }, { limit: 1, sort: { hours: -1 } }),
      );
      expect(error.errors).toMatchObject([{ path: "hours", code: "FIELD_OP_MAX" }]);
      expect(await hours()).toEqual([40, 30, 30, 39]);
    });

    it("with a list operator", async () => {
      const patch = (by: number) => ({ tags: { $insert: ["y"] }, hours: { $inc: by } });
      const error = await refusal(t().updateMany({ group: "a" }, patch(11)));
      expect(error.errors).toMatchObject([{ path: "hours", code: "FIELD_OP_MAX" }]);
      expect(await hours()).toEqual([20, 30, 10, 39]);
      expect((await row(1)).tags).toEqual(["x"]);
      expect(await t().updateMany({ group: "a" }, patch(10))).toMatchObject({ matchedCount: 3 });
      expect(await hours()).toEqual([30, 40, 20, 39]);
      expect((await row(3)).tags).toEqual(["x", "y"]);
    });

    it("calls at the same time never pass the limit together", async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          t()
            .updateMany({ id: 3 }, { hours: { $inc: 10 } })
            .then(
              (r: { matchedCount: number }) => r.matchedCount,
              () => "refused",
            ),
        ),
      );
      const written = results.filter((r) => r === 1).length;
      expect(results.filter((r) => r === "refused")).toHaveLength(6 - written);
      expect((await row(3)).hours).toBe(10 + 10 * written);
      expect(written).toBeGreaterThan(0);
      expect(written).toBeLessThanOrEqual(3);
    });
  });
}
