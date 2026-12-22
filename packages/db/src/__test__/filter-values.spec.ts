import { describe, it, expect, beforeAll } from "vite-plus/test";

import { DbSpace } from "../table/db-space";
import type { AtscriptDbTable } from "../table/db-table";
import type { TDbFieldMeta } from "../types";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

/**
 * Filter values are checked against the field's declared type (since
 * 0.1.147): a value that cannot denote the type is `INVALID_QUERY` with the
 * field as `path`, before any adapter call — on every read, aggregate,
 * mutation filter and relational-predicate operand.
 */

/** Relational-style mock that renders relational predicates. */
class RelAdapter extends MockAdapter {
  override supportsRelationFilters(): boolean {
    return true;
  }
}

/** Document-style mock: arrays / nested objects addressable. */
class DocAdapter extends NestedMockAdapter {
  override supportsRelationFilters(): boolean {
    return true;
  }
  override canFilterField(fd: TDbFieldMeta): boolean {
    return !fd.encrypted;
  }
}

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/filter-values.as");
});

function tables(factory: () => MockAdapter = () => new RelAdapter()) {
  const adapters: MockAdapter[] = [];
  const space = new DbSpace(() => {
    const a = factory();
    adapters.push(a);
    return a;
  });
  const owners = space.getTable(fx.FvOwner) as AtscriptDbTable;
  const items = space.getTable(fx.FvItem) as AtscriptDbTable;
  owners.getMetadata();
  items.getMetadata();
  const calls = () => adapters.flatMap((a) => a.calls);
  return { owners, items, calls };
}

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; errors: Array<{ path: string; message: string }> };
  }
  throw new Error("expected rejection");
}

async function expectRejected(
  table: AtscriptDbTable,
  filter: Record<string, unknown>,
  path: string,
  message?: RegExp,
) {
  const err = await rejection(table.findMany({ filter } as any));
  expect(err.code).toBe("INVALID_QUERY");
  expect(err.errors).toHaveLength(1);
  expect(err.errors[0]!.path).toBe(path);
  expect(err.errors[0]!.message).toContain(`Invalid filter value for "${path}"`);
  if (message) expect(err.errors[0]!.message).toMatch(message);
}

async function expectAccepted(table: AtscriptDbTable, filter: Record<string, unknown>) {
  await expect(table.findMany({ filter } as any)).resolves.toBeDefined();
}

/** The refusal of a plain `key` in an operator map, pointing to its dot `path`. */
const plain = (key: string, path: string) =>
  new RegExp(`"${key}" is no operator — filter inside an object by its dot path \\("${path}"\\)`);

describe("filter values — non-finite numbers", () => {
  it("rejects NaN and ±Infinity on number and decimal fields, top-level and in lists", async () => {
    const { items, calls } = tables();
    await expectRejected(items, { n: Number.NaN }, "n", /expected a number, got NaN/);
    await expectRejected(items, { n: Number.POSITIVE_INFINITY }, "n", /got Infinity/);
    await expectRejected(items, { n: { $gt: Number.NEGATIVE_INFINITY } }, "n", /\(\$gt\)/);
    await expectRejected(items, { n: { $in: [1, Number.POSITIVE_INFINITY] } }, "n", /\(\$in\)/);
    await expectRejected(items, { price: Number.NaN }, "price");
    await expectRejected(items, { qty: Number.POSITIVE_INFINITY }, "qty");
    expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
    await expectAccepted(items, { n: 0 });
    await expectAccepted(items, { n: -0 });
    await expectAccepted(items, { n: { $in: [1, 1.5] } });
  });
});

describe("filter values — number fields", () => {
  it("rejects values that cannot denote a number", async () => {
    const { items, calls } = tables();
    await expectRejected(items, { n: "x" }, "n", /expected a number, got "x"/);
    await expectRejected(items, { n: { $gte: "abc" } }, "n", /\(\$gte\)/);
    await expectRejected(items, { n: true }, "n", /got true/);
    await expectRejected(items, { n: "" }, "n");
    await expectRejected(items, { n: { $in: [1, "x"] } }, "n", /\(\$in\).*got "x"/);
    await expectRejected(items, { n: { $nin: ["x"] } }, "n");
    await expectRejected(items, { n: { $eq: { a: 1 } } }, "n", /got an object/);
    await expectRejected(items, { qty: "1.5x" }, "qty");
    expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
  });

  it("a timestamp names epoch milliseconds; an ISO string is rejected", async () => {
    const { items } = tables();
    await expectRejected(
      items,
      { ts: { $gte: "2026-01-01T00:00:00Z" } },
      "ts",
      /expected an integer \(epoch milliseconds\)/,
    );
    await expectAccepted(items, { ts: { $gte: 1767225600000 } });
    await expectAccepted(items, { ts: "1767225600000" });
    await expectRejected(items, { ts: 1500.5 }, "ts");
  });

  it("integer fields (number.int, timestamps) reject fractions — integer columns cannot parse them", async () => {
    const { items } = tables();
    await expectRejected(items, { qty: { $gt: 5.5 } }, "qty", /expected an integer, got 5.5/);
    await expectRejected(items, { qty: "5.5" }, "qty");
    await expectRejected(items, { qty: "1e3" }, "qty");
    await expectRejected(items, { qty: { $in: [1, 2.5] } }, "qty");
    await expectAccepted(items, { qty: { $gt: 5, $lt: "10" } });
    await expectAccepted(items, { qty: 5.0 });
    // A plain number takes any decimal literal — not hex, not Infinity.
    await expectAccepted(items, { n: { $gt: 5.5 } });
    await expectAccepted(items, { n: "1e3" });
    await expectRejected(items, { n: "0x10" }, "n");
    await expectRejected(items, { n: "Infinity" }, "n");
  });

  // Why: a number comparand becomes a JS number — "1e400" would reach the engine as
  // Infinity (since 0.1.209 it is refused like any value the field cannot hold).
  it("refuses numeric text beyond a JS number on number and integer fields", async () => {
    const { items, calls } = tables();
    await expectRejected(items, { n: "1e400" }, "n", /expected a number, got "1e400"/);
    await expectRejected(items, { n: { $gt: "-1e400" } }, "n");
    await expectRejected(items, { n: { $in: [1, "1e400"] } }, "n");
    await expectRejected(items, { qty: "9".repeat(400) }, "qty");
    expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
    await expectAccepted(items, { n: "1e300" });
    // A decimal is exact text, never read as a JS number.
    await expectAccepted(items, { price: "1e400" });
  });

  // Why: filter values are request input — the numeric check must not backtrack
  // quadratically on a long digit run (CPU DoS).
  it("checks a long numeric-looking value in linear time", async () => {
    const { items } = tables();
    const started = performance.now();
    await expectRejected(items, { n: `${"1".repeat(50_000)}x` }, "n");
    await expectRejected(items, { price: `${"1".repeat(50_000)}.x` }, "price");
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("`@expect.int` on a nullable number makes it an integer field", async () => {
    const { items, calls } = tables();
    await expectRejected(items, { seq: "1.5" }, "seq", /expected an integer, got "1.5"/);
    await expectRejected(items, { seq: { $in: [1, 2.5] } }, "seq");
    expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
    await expectAccepted(items, { seq: "5" });
    await expectAccepted(items, { seq: null });
    // Without `@expect.int` a nullable number takes any decimal literal.
    await expectAccepted(items, { maybe: "1.5" });
  });

  it("accepts numbers, numeric strings, null and the null-ish operators", async () => {
    const { items } = tables();
    for (const filter of [
      { n: 5 },
      { n: "5" },
      { n: " 5.5 " },
      { n: { $gte: "-1e3", $lt: 10 } },
      { n: { $in: [1, "2"] } },
      { n: null },
      { n: { $ne: null } },
      { n: { $exists: true } },
      { qty: 3 },
      { level: 2 },
    ]) {
      await expectAccepted(items, filter);
    }
  });
});

describe("filter values — boolean, decimal, string, literal and union fields", () => {
  it("booleans accept true / false and 0 / 1 only", async () => {
    const { items } = tables();
    await expectAccepted(items, { flag: true });
    await expectAccepted(items, { flag: { $ne: false } });
    await expectAccepted(items, { flag: 1 });
    await expectAccepted(items, { flag: { $in: [0, true] } });
    await expectRejected(items, { flag: "yes" }, "flag", /expected a boolean/);
    await expectRejected(items, { flag: "true" }, "flag");
    await expectRejected(items, { flag: 2 }, "flag");
  });

  it("decimals accept numbers and numeric strings", async () => {
    const { items } = tables();
    await expectAccepted(items, { price: "12.50" });
    await expectAccepted(items, { price: { $gt: 12.5 } });
    await expectRejected(items, { price: "12,50" }, "price", /expected a decimal/);
  });

  it("strings accept every primitive (the URL grammar reads `?code=123` as a number)", async () => {
    const { items } = tables();
    for (const filter of [
      { label: "x" },
      { label: 123 },
      { label: true },
      { email: "a@b.c" },
      { label: { $regex: "^a" } },
      { label: /^a/i },
      // Literal unions are checked by their primitive type, not membership.
      { kind: "zzz" },
    ]) {
      await expectAccepted(items, filter);
    }
    await expectRejected(items, { label: { $eq: { a: 1 } } }, "label", /got an object/);
    await expectRejected(items, { level: "x" }, "level", /expected a number/);
  });

  it("$regex needs a string field and a string pattern", async () => {
    const { items } = tables();
    await expectRejected(items, { n: { $regex: "^5" } }, "n", /needs a string or integer field/);
    await expectRejected(items, { n: /5/ }, "n", /needs a string or integer field/);
    await expectRejected(items, { label: { $regex: 5 } }, "label", /expected a regular expression/);
  });

  it("a union accepts what any member accepts", async () => {
    const { items } = tables();
    await expectAccepted(items, { mixed: 5 });
    await expectAccepted(items, { mixed: false });
    await expectRejected(items, { mixed: "x" }, "mixed", /expected a number or a boolean/);
  });
});

describe("filter values — structure", () => {
  it("walks $and / $or / $not", async () => {
    const { items } = tables();
    await expectRejected(items, { $or: [{ n: 1 }, { n: "x" }] }, "n");
    await expectRejected(items, { $and: [{ label: "a" }, { $not: { flag: "x" } }] }, "flag");
  });

  it("the path guard answers first (unknown / unfilterable fields)", async () => {
    const { items } = tables();
    const unknown = await rejection(items.findMany({ filter: { zzz: "x" } } as any));
    expect(unknown.errors[0]!.message).toBe('Unknown field "zzz"');
    // Arrays are JSON columns on relational adapters.
    const json = await rejection(items.findMany({ filter: { scores: "x" } } as any));
    expect(json.errors[0]!.message).toContain("cannot filter");
  });

  it("document adapters: an array field checks its element type; JSON contents stay opaque", async () => {
    const { items } = tables(() => new DocAdapter());
    await expectAccepted(items, { tags: "a" });
    await expectAccepted(items, { tags: { $in: ["a", "b"] } });
    await expectAccepted(items, { scores: 5 });
    await expectAccepted(items, { scores: { $in: [1, 2] } });
    await expectRejected(items, { scores: "x" }, "scores", /expected a number/);
    await expectRejected(items, { scores: { $in: [1, "x"] } }, "scores");
    await expectAccepted(items, { "blob.v": "anything" });
  });

  it("relational predicate operands are checked by the related table (path under the relation)", async () => {
    const { owners, calls } = tables();
    const err = await rejection(owners.findMany({ filter: { items: { $some: { n: "x" } } } }));
    expect(err.code).toBe("INVALID_QUERY");
    expect(err.errors[0]!.path).toBe("items.n");
    expect(err.errors[0]!.message).toContain('Invalid filter value for "n"');
    await expect(
      owners.findMany({ filter: { items: { $none: { n: { $gte: 5 } } } } }),
    ).resolves.toBeDefined();
    expect(calls().filter((c) => c.method === "findMany")).toHaveLength(1);
  });

  it("mutation filters are checked before any write", async () => {
    const { items, calls } = tables();
    const del = await rejection(items.deleteMany({ n: "x" } as any));
    expect(del.errors[0]!.path).toBe("n");
    const upd = await rejection(items.updateMany({ flag: "x" } as any, { label: "y" } as any));
    expect(upd.errors[0]!.path).toBe("flag");
    expect(calls().filter((c) => c.method.endsWith("Many"))).toHaveLength(0);
  });

  it("count / findManyWithCount / findOne share the check", async () => {
    const { items } = tables();
    for (const op of [
      () => items.count({ filter: { n: "x" } } as any),
      () => items.findOne({ filter: { n: "x" } } as any),
      () => items.findManyWithCount({ filter: { n: "x" } } as any),
    ]) {
      const err = await rejection(op());
      expect(err.errors[0]!.path).toBe("n");
    }
  });
});

describe("filter values — aggregates", () => {
  const select = [
    "label",
    { $fn: "sum", $field: "n", $as: "total" },
    { $fn: "count", $field: "*", $as: "cnt" },
    { $fn: "max", $field: "flag", $as: "anyFlag" },
  ];

  it("checks $having against aggregate result types and $groupBy fields", async () => {
    const { items } = tables();
    const having = async ($having: Record<string, unknown>) =>
      rejection(
        items.aggregate({
          filter: {},
          controls: { $groupBy: ["label"], $select: select, $having },
        } as any),
      );
    expect((await having({ total: "x" })).errors[0]).toMatchObject({
      path: "total",
      message: expect.stringContaining("expected a number"),
    });
    expect((await having({ cnt: { $gt: "lots" } })).errors[0]!.path).toBe("cnt");
    expect((await having({ cnt: { $gt: 1.5 } })).errors[0]!.message).toContain(
      "expected an integer",
    );
    expect((await having({ anyFlag: "x" })).errors[0]!.message).toContain("expected a boolean");
    expect((await having({ total: { $gt: "1e400" } })).errors[0]!.path).toBe("total");
  });

  it("valid $having values and the aggregate's filter pass", async () => {
    const { items } = tables();
    await expect(
      items.aggregate({
        filter: { n: { $gte: 0 } },
        controls: {
          $groupBy: ["label"],
          $select: select,
          $having: { total: { $gt: 5 }, cnt: "2", label: 7, anyFlag: true },
        },
      } as any),
    ).resolves.toBeDefined();
    const err = await rejection(
      items.aggregate({
        filter: { n: "x" },
        controls: { $groupBy: ["label"], $select: select },
      } as any),
    );
    expect(err.errors[0]!.path).toBe("n");
  });
});

describe("filter values — $size (array length)", () => {
  /**
   * `$size` compares an array field's length — the one comparison that is not
   * about an element, so it is checked even where the element kinds are opaque.
   */
  it("is accepted on an array field — nullable, object elements and @db.json arrays included", async () => {
    const { items } = tables(() => new DocAdapter());
    await expectAccepted(items, { tags: { $size: 0 } });
    await expectAccepted(items, { labels: { $size: 2 } });
    await expectAccepted(items, { lines: { $size: 1 } });
    await expectAccepted(items, { docs: { $size: 3 } });
    await expectAccepted(items, { tags: { $size: 2, $eq: "a" } });
    // "empty or missing": `$size: 0` alone does not match a missing field
    await expectAccepted(items, {
      $or: [{ tags: { $exists: false } }, { tags: { $size: 0 } }],
    });
  });

  it("is refused on a scalar, an object and a db.geoPoint (stored as GeoJSON by MongoDB) before any adapter call", async () => {
    const { items, calls } = tables(() => new DocAdapter());
    const notArray = /\(\$size\): needs an array field \(not a db\.geoPoint, not inside an array\)/;
    await expectRejected(items, { n: { $size: 1 } }, "n", notArray);
    await expectRejected(items, { label: { $size: 0 } }, "label", notArray);
    await expectRejected(items, { blob: { $size: 1 } }, "blob", notArray);
    await expectRejected(items, { loc: { $size: 2 } }, "loc", notArray);
    // inside an array of objects `$size` would count the outer elements' arrays
    await expectRejected(items, { "lines.marks": { $size: 1 } }, "lines.marks", notArray);
    await expectRejected(items, { $not: { $or: [{ tags: "a" }, { n: { $size: 1 } }] } }, "n");
    expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
  });

  it("takes an integer from 0 to 2^31 - 1 — never text, a fraction or a negative length", async () => {
    const { items } = tables(() => new DocAdapter());
    // MongoDB reads a length as a 32-bit integer: 2^31 is no length there
    for (const operand of [-1, 1.5, "2", null, true, Number.NaN, 2 ** 31]) {
      await expectRejected(
        items,
        { tags: { $size: operand } },
        "tags",
        /expected an array length \(an integer from 0 to 2147483647\)/,
      );
    }
  });

  it("relational adapters: an array field keeps its JSON-column refusal; a scalar gets the $size refusal", async () => {
    const { items } = tables();
    const json = await rejection(items.findMany({ filter: { tags: { $size: 0 } } } as any));
    expect(json.code).toBe("INVALID_QUERY");
    expect(json.errors[0]!.path).toBe("tags");
    expect(json.errors[0]!.message).toContain("cannot filter");
    expect(json.errors[0]!.message).toContain("(accepted operators: $exists)");
    await expectRejected(items, { n: { $size: 1 } }, "n", /\(\$size\): needs an array field/);
  });

  it("an aggregate alias is no array: $size in $having is refused", async () => {
    const { items } = tables(() => new DocAdapter());
    const err = await rejection(
      items.aggregate({
        filter: {},
        controls: {
          $groupBy: ["label"],
          $select: ["label", { $fn: "count", $field: "*", $as: "cnt" }],
          $having: { cnt: { $size: 1 } },
        },
      } as any),
    );
    expect(err.errors[0]).toMatchObject({
      path: "cnt",
      message: expect.stringContaining("($size): needs an array field"),
    });
  });

  it("the operand reaches the adapter as the length, never formatted as a stored value", async () => {
    /** An adapter formatting an array's stored values (like MongoDB's ObjectId arrays). */
    class FormattingAdapter extends DocAdapter {
      override formatValue(fd: TDbFieldMeta) {
        return fd.path === "bigs" || fd.path === "scores"
          ? (value: unknown) => ({ stored: value })
          : undefined;
      }
    }
    const { items, calls } = tables(() => new FormattingAdapter());
    await items.findMany({ filter: { amounts: { $size: 2 } } } as any);
    await items.findMany({ filter: { bigs: { $size: 2, $eq: "5" } } } as any);
    await items.findMany({ filter: { scores: { $size: 2, $in: ["4"], $gt: "1.5" } } } as any);
    const filters = calls()
      .filter((c) => c.method === "findMany")
      .map((c) => c.args[0].filter);
    // a decimal[] / long[] length is no decimal / long: no exact-kind text
    expect(filters[0]).toEqual({ amounts: { $size: 2 } });
    expect(filters[1]).toEqual({ bigs: { $size: 2, $eq: { stored: "5" } } });
    // a number[] comparand is a number first, then the array's storage form
    expect(filters[2]).toEqual({
      scores: { $size: 2, $in: [{ stored: 4 }], $gt: { stored: 1.5 } },
    });
  });

  it("an array field compares by element: a whole array is refused, $in / $nin take elements", async () => {
    const { items, calls } = tables(() => new DocAdapter());
    const element = /compare an element, not the whole array \(an empty array is \$size: 0\)/;
    for (const op of ["$eq", "$ne", "$gt", "$lte", "$regex"]) {
      await expectRejected(items, { tags: { [op]: ["a"] } }, "tags", element);
    }
    await expectRejected(items, { tags: { $in: ["a", ["b"]] } }, "tags", element);
    await expectRejected(items, { scores: { $nin: [[]] } }, "scores", element);
    // object elements (opaque kinds) and @db.json arrays too
    await expectRejected(items, { lines: { $eq: [{ v: 1 }] } }, "lines", element);
    await expectRejected(items, { docs: { $ne: [] } }, "docs", element);
    expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
    await expectAccepted(items, { tags: { $in: ["a", "b"] } });
    // a db.geoPoint is a value, not an array field: it is compared whole
    await expectAccepted(items, { loc: { $eq: [1, 2] } });
  });

  it("a comparand is never a list but on a value compared whole (db.geoPoint, tuple, opaque)", async () => {
    // adapters disagree on a list comparand: SQL binds an array parameter,
    // MongoDB compares the whole value with it
    const list = /a list is no filter value — use \$in to match one of several/;
    for (const factory of [() => new DocAdapter(), () => new RelAdapter()]) {
      const { items, calls } = tables(factory);
      await expectRejected(items, { n: { $eq: [1, 2] } }, "n", list);
      await expectRejected(items, { n: { $gt: ["5"] } }, "n", list);
      await expectRejected(items, { n: { $in: [[1]] } }, "n", list);
      await expectRejected(items, { label: { $nin: ["a", ["b"]] } }, "label", list);
      await expectRejected(items, { label: { $regex: ["a"] } }, "label", list);
      expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
    }
    const { items } = tables(() => new DocAdapter());
    await expectAccepted(items, { loc: { $in: [[1, 2]] } });
    await expectAccepted(items, { pair: { $eq: [1, "a"] } });
    await expectAccepted(items, { pair: { $nin: [[1, "a"]] } });
    await expectAccepted(items, { blob: { $eq: [1] } });
    await expectAccepted(items, { n: { $in: [1, 2] } });
  });

  it("an operator map holds operators only: a plain key points to the object's dot path", async () => {
    for (const factory of [() => new DocAdapter(), () => new RelAdapter()]) {
      const { items, calls } = tables(factory);
      await expectRejected(items, { label: { city: "X" } }, "label", plain("city", "label.city"));
      await expectRejected(items, { n: { $gt: 1, max: 5 } }, "n", plain("max", "n.max"));
      expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
    }
    const { items } = tables(() => new DocAdapter());
    await expectRejected(items, { blob: { v: 1 } }, "blob", plain("v", "blob.v"));
    await expectAccepted(items, { "blob.v": 1 });
    // an operand object is no key of the map: it stays the operator's business
    await expectAccepted(items, { blob: { $eq: { v: 1 } } });
    await expectAccepted(items, { owner: { $some: { name: "x" } } });
  });

  it("a list is no bare value on any field (the walker would read it as an operator map)", async () => {
    const { items, calls } = tables(() => new DocAdapter());
    const list = /a list is no filter value — use \$in to match one of several/;
    await expectRejected(items, { label: ["a", "b"] }, "label", list);
    await expectRejected(items, { tags: ["a"] }, "tags", list);
    await expectRejected(items, { loc: [1, 2] }, "loc", list);
    await expectRejected(tables().items, { n: [1, 2] }, "n", list);
    expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
  });

  it("$in / $nin take a list, on every adapter kind (a SQL builder would crash mapping a scalar)", async () => {
    for (const factory of [() => new DocAdapter(), () => new RelAdapter()]) {
      const { items, calls } = tables(factory);
      const notList = /\(\$n?in\): expected a list of values/;
      await expectRejected(items, { label: { $in: "a" } }, "label", notList);
      await expectRejected(items, { n: { $nin: 1 } }, "n", notList);
      expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
      await expectAccepted(items, { label: { $in: ["a"] } });
    }
  });
});

/** The closed-set refusal of `op`. */
const unknown = (op: string) => new RegExp(`Unknown filter operator "\\${op}" on .* closed set`);

describe("filter values — the field operators are a closed set", () => {
  it("refuses an operator outside the set on every adapter kind, before any adapter call", async () => {
    for (const [factory, nested] of [
      [() => new DocAdapter(), true],
      [() => new RelAdapter(), false],
    ] as const) {
      const { items, calls } = tables(factory);
      for (const [filter, op] of [
        [{ tags: { $all: ["a"] } }, "$all"],
        [{ tags: { $elemMatch: { $eq: "a" } } }, "$elemMatch"],
        [{ n: { $not: { $eq: 1 } } }, "$not"],
        [{ label: { $regex: "a", $options: "i" } }, "$options"],
        [{ n: { $type: "number" } }, "$type"],
      ] as const) {
        const field = Object.keys(filter)[0]!;
        const err = await rejection(items.findMany({ filter } as any));
        expect(err.code).toBe("INVALID_QUERY");
        expect(err.errors[0]!.path).toBe(field);
        // relational adapters refuse a JSON column's operators first (accepted: $exists)
        if (field !== "tags" || nested) {
          expect(err.errors[0]!.message).toMatch(unknown(op));
        }
      }
      expect(calls().filter((c) => c.method === "findMany")).toHaveLength(0);
    }
  });

  it("covers $where, $having and mutation filters; the internal integer pattern keeps its message", async () => {
    class WhereAdapter extends DocAdapter {
      override supportsConditionalAggregates(): boolean {
        return true;
      }
    }
    const { items, calls } = tables(() => new WhereAdapter());
    const aggregate = (controls: object) =>
      rejection(items.aggregate({ filter: {}, controls } as any));
    const cnt = { $fn: "count", $field: "*", $as: "cnt" };
    const where = await aggregate({
      $groupBy: ["label"],
      $select: ["label", { ...cnt, $where: { n: { $mod: [2, 0] } } }],
    });
    expect(where.errors[0]!.message).toMatch(unknown("$mod"));
    const having = await aggregate({
      $groupBy: ["label"],
      $select: ["label", cnt],
      $having: { cnt: { $mod: [2, 0] } },
    });
    expect(having.errors[0]).toMatchObject({
      path: "cnt",
      message: expect.stringMatching(unknown("$mod")),
    });
    const del = await rejection(items.deleteMany({ n: { $all: [1] } } as any));
    expect(del.errors[0]!.message).toMatch(unknown("$all"));
    const internal = await rejection(
      items.findMany({ filter: { qty: { $integerRegex: "1" } } } as any),
    );
    expect(internal.errors[0]!.message).toContain("is internal — use $regex");
    expect(calls().filter((c) => c.method !== "ensureTable")).toHaveLength(0);
  });
});

describe("what reaches the adapter", () => {
  /** Writes text as `s:<text>`: shows which operands take the storage step. */
  class PrefixAdapter extends DocAdapter {
    override formatValue(fd: TDbFieldMeta) {
      return fd.path === "label" ? (v: unknown) => `s:${String(v)}` : undefined;
    }
  }
  const translated = async (filter: Record<string, unknown>) => {
    const { items, calls } = tables(() => new PrefixAdapter());
    await items.findMany({ filter, controls: {} } as any);
    return (calls().at(-1)!.args[0] as { filter: unknown }).filter;
  };

  it("compared operands take the field's storage form; a pattern, a length and a flag do not", async () => {
    expect(
      await translated({
        label: { $gt: 5, $in: ["a", 1, null], $regex: "^x", $exists: true },
        tags: { $size: 1, $ne: 7 },
      }),
    ).toEqual({
      label: { $gt: "s:5", $in: ["s:a", "s:1", null], $regex: "^x", $exists: true },
      tags: { $size: 1, $ne: "7" },
    });
  });

  it("values of several kinds and JSON values stay as given", async () => {
    const filter = { mixed: { $in: [1, true] }, "blob.v": "5", amounts: "1.0" };
    expect(await translated(filter)).toEqual(filter);
  });

  it("a RegExp is one operator: $regex, negated under $ne", async () => {
    expect(await translated({ label: /a/ })).toEqual({ label: { $regex: /a/ } });
    expect(await translated({ label: { $eq: /a/i, $ne: "b" } })).toEqual({
      label: { $regex: /a/i, $ne: "s:b" },
    });
    expect(await translated({ n: 1, label: { $ne: /a/g } })).toEqual({
      $and: [{ n: 1 }, { $not: { label: { $regex: /a/ } } }],
    });
    expect(await translated({ label: { $regex: "/a/gi" } })).toEqual({
      label: { $regex: "/a/i" },
    });
  });

  it("a pattern on a JSON value must be a pattern too", async () => {
    const { items } = tables(() => new DocAdapter());
    const error = await rejection(
      items.findMany({ filter: { "blob.v": { $regex: 5 } }, controls: {} } as any),
    );
    expect(error).toMatchObject({ code: "INVALID_QUERY", errors: [{ path: "blob.v" }] });
  });
});
