import { describe, expect, it } from "vite-plus/test";

import { opLimitsOf } from "../patch/op-limits";

/** The range of the stored value for `op` on a field `n` with `limits`, and whether an empty field may pass. */
function rangeOf(limits: Record<string, unknown>, op: Record<string, number>) {
  const type = { metadata: new Map(Object.entries(limits)) } as never;
  const found = opLimitsOf({ n: op }, new Map([["n", type]]), new Set());
  if (!found) return undefined;
  const [first] = (found.within as { $and: any[] }).$and;
  const inside = (first.$or ? first.$or[0] : first).$and as Array<{ n: Record<string, number> }>;
  const range = Object.assign({}, ...inside.map((part) => part.n)) as Record<string, number>;
  return { range, empty: first.$or !== undefined, beyond: (found.beyond as { $or: any[] }).$or };
}

const holds = (range: Record<string, number>, x: number) =>
  (range.$lt === undefined || x < range.$lt) &&
  (range.$lte === undefined || x <= range.$lte) &&
  (range.$gt === undefined || x > range.$gt) &&
  (range.$gte === undefined || x >= range.$gte);

describe("opLimitsOf — a limit of the result as a limit of the stored value", () => {
  const int = { "expect.int": true, "expect.min": { minValue: 0 }, "expect.max": { maxValue: 40 } };

  it("no operator, or no limit: nothing to add", () => {
    expect(rangeOf({}, { $inc: 1 })).toBeUndefined();
    expect(rangeOf({ "expect.int": true }, { $inc: 1 })).toBeUndefined();
    expect(opLimitsOf({ n: 5, o: { a: 1 }, l: [1] }, new Map(), new Set())).toBeUndefined();
  });

  it("$inc and $dec shift it, $mul scales it, and turns it for a negative factor", () => {
    expect(rangeOf(int, { $inc: 15 })).toEqual({
      range: { $gte: -15, $lte: 25 },
      empty: true,
      beyond: [{ n: { $lt: -15 } }, { n: { $gt: 25 } }],
    });
    expect(rangeOf(int, { $dec: 5 })).toMatchObject({ range: { $gte: 5, $lte: 45 }, empty: false });
    expect(rangeOf(int, { $mul: 3 })!.range).toEqual({ $gte: 0, $lte: 13 });
    expect(rangeOf(int, { $mul: -3 })!.range).toEqual({ $lte: 0, $gte: -13 });
    // stores 0 in every row: checked by the validator
    expect(rangeOf(int, { $mul: 0 })).toBeUndefined();
  });

  it("an empty field counts as 0: it is out where 0 is", () => {
    expect(rangeOf(int, { $inc: 41 })).toMatchObject({ empty: false });
    expect(rangeOf(int, { $inc: 41 })!.beyond).toContainEqual({ n: null });
    expect(rangeOf(int, { $inc: 40 })).toMatchObject({ empty: true });
  });

  it("whole numbers: exactly the rows whose result keeps the limits", () => {
    for (const limits of [
      int,
      { "expect.int": true, "expect.exclusiveMin": -7, "expect.exclusiveMax": 11 },
    ]) {
      const [lo, hi] = limits === int ? [0, 40] : [-6, 10];
      for (let by = -9; by <= 9; by++) {
        const inc = rangeOf(limits, { $inc: by })!.range;
        const mul = by === 0 ? undefined : rangeOf(limits, { $mul: by })!.range;
        for (let x = -60; x <= 60; x++) {
          expect(holds(inc, x), `${x} + ${by}`).toBe(x + by >= lo && x + by <= hi);
          if (mul) expect(holds(mul, x), `${x} * ${by}`).toBe(x * by >= lo && x * by <= hi);
        }
      }
    }
  });

  it("a field for fractions with whole numbers around it: a whole bound", () => {
    expect(rangeOf({ "expect.max": 40 }, { $inc: 15 })!.range).toEqual({ $lte: 25 });
    expect(rangeOf({ "expect.max": 1 }, { $inc: 0.9 })!.range.$lte).toBeCloseTo(0.1, 12);
  });

  it("fractions: a result on the limit is never refused, one past it never stored", () => {
    for (let m = 1; m <= 120; m += 7) {
      const max = m / 100;
      const limits = { "expect.max": { maxValue: max } };
      for (let b = 1; b <= 120; b++) {
        const by = b / 100;
        const inc = rangeOf(limits, { $inc: by })!.range;
        const mul = rangeOf(limits, { $mul: by })!.range;
        for (let c = -10; c <= 130; c++) {
          const x = c / 100;
          for (const [range, result] of [
            [inc, x + by],
            [mul, x * by],
          ] as const) {
            if (result <= max)
              expect(holds(range, x), `${x}, ${by}: ${result} <= ${max}`).toBe(true);
            // (a rounding error past the limit counts as on it)
            if (result > max + 1e-12) expect(holds(range, x), `${x}, ${by}`).toBe(false);
          }
        }
      }
    }
  });

  it("a refused result on an exclusive limit is the limit, whatever the rounding", () => {
    const type = { metadata: new Map([["expect.exclusiveMax", 100]]) } as never;
    const change = (op: Record<string, number>) =>
      opLimitsOf({ n: op }, new Map([["n", type]]), new Set())!;
    expect(128.01 - 28.01).toBeLessThan(100);
    expect(change({ $dec: 28.01 }).resultsFor({ n: 128.01 })).toEqual({ n: 100 });
    expect(change({ $dec: 1 }).resultsFor({ n: 128 })).toEqual({ n: 127 });
  });

  it("a factor so small that the bound is past every number", () => {
    const limits = { "expect.min": -5, "expect.max": 40 };
    expect(rangeOf(limits, { $mul: 1e-310 })!.range).toEqual({
      $gte: -Number.MAX_VALUE,
      $lte: Number.MAX_VALUE,
    });
  });
});
