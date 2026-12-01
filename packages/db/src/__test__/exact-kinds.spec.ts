import { beforeAll, describe, expect, it } from "vite-plus/test";

import type { TExactKind } from "../shared/exact";
import { aliasKinds, fieldKind } from "../query/aggregate-fns";
import { parseDefaultLiteral } from "../table/db-readable";
import { DbSpace } from "../table/db-space";
import { ALL_AGGREGATE_FNS } from "../query/aggregate-fns";
import type { DbQuery, TDbFieldMeta, TDbInsertManyResult } from "../types";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

// The core's per-designType rules for the exact kinds (since 0.1.209):
// `decimal` and `long` are text in JS on every read path, their comparands
// reach the adapter as text, a numeric-string comparand of a `number` field
// as a number, and aggregate aliases by what they hold.

let fx: Record<string, any>;

const MAX = "9223372036854775807";
const MIN = "-9223372036854775808";

/** A relational mock that records the exact comparands it is handed. */
class ExactMockAdapter extends MockAdapter {
  comparands: Array<[TExactKind, string]> = [];
  exactComparand(kind: TExactKind, text: string): unknown {
    this.comparands.push([kind, text]);
    return { [kind]: text };
  }
  /** An insert answered like an engine: the generated key as the driver returns it (a bigint). */
  generatedId: unknown;
  override async insertMany(data: Array<Record<string, unknown>>): Promise<TDbInsertManyResult> {
    await super.insertMany(data);
    return {
      insertedCount: data.length,
      insertedIds: data.map((row) => this._resolveInsertedId(row, this.generatedId)),
    };
  }
  override aggregateFns() {
    return ALL_AGGREGATE_FNS;
  }
  override supportsConditionalAggregates(): boolean {
    return true;
  }
  override supportsNestedAggregates(): boolean {
    return true;
  }
}

/** The row the adapter's (only) insert received. */
const inserted = (adapter: MockAdapter) =>
  (adapter.calls.find((c) => c.method === "insertMany")!.args[0] as Array<Record<string, any>>)[0]!;

function tableOf(type: unknown, adapter = new ExactMockAdapter()) {
  const space = new DbSpace(() => adapter);
  return { table: space.getTable(type as never) as any, adapter };
}

/** The filter the adapter received for `filter` (a `findMany`). */
async function sent(table: any, adapter: MockAdapter, filter: Record<string, unknown>) {
  adapter.calls = [];
  await table.findMany({ filter });
  return (adapter.calls.find((c) => c.method === "findMany")!.args[0] as DbQuery).filter;
}

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/exact-kinds.as");
});

describe("reads — the kind's text on every path", () => {
  // Why: drivers return a BIGINT as a number / bigint / Long and a NUMERIC as a number or
  // text — the core read step makes a long its integer text and a decimal its text,
  // passing the engine's own text through untouched (no "12.50" → "12.5").
  it("relational: engine values become text, engine text passes through", async () => {
    const { table, adapter } = tableOf(fx.EkItem);
    adapter.store.set("ek_items", [
      {
        id: 9007199254740993n,
        big: 2n ** 63n - 1n,
        price: 12.5,
        score: 3,
        parts__amount: "12345678901234567.890",
        parts__count: 42,
        blob: JSON.stringify({ amount: 1.5 }),
        tags: JSON.stringify([1.5]),
      },
      { id: "2", big: MIN, price: "12.50", score: 1, parts__amount: "0.10", parts__count: "-7" },
    ]);
    const [a, b] = await table.findMany({ filter: {} });
    expect(a).toMatchObject({
      id: "9007199254740993",
      big: MAX,
      price: "12.5",
      parts: { amount: "12345678901234567.890", count: "42" },
      // a decimal inside a JSON value is that JSON's own text / number
      blob: { amount: 1.5 },
      tags: [1.5],
    });
    expect(b).toMatchObject({
      id: "2",
      big: MIN,
      price: "12.50",
      parts: { amount: "0.10", count: "-7" },
    });
  });

  // Why: a document adapter returns nested objects — the read step reaches nested leaves too.
  it("document: the read step walks plain nested objects, never a JSON value or an array", async () => {
    const { table, adapter } = tableOf(fx.EkItem, new NestedMockAdapter() as ExactMockAdapter);
    adapter.store.set("ek_items", [
      {
        id: 5,
        big: { toString: () => MAX },
        price: 0.1,
        score: 1,
        parts: { amount: 1e-7, count: 9007199254740993n },
        blob: { amount: 2.5 },
        tags: [1.5],
      },
    ]);
    const [row] = await table.findMany({ filter: {} });
    expect(row).toEqual({
      id: "5",
      big: MAX,
      price: "0.1",
      score: 1,
      parts: { amount: "0.0000001", count: "9007199254740993" },
      blob: { amount: 2.5 },
      tags: [1.5],
    });
  });

  // Why: an inserted id is a read path too — a generated long key (a rowid, `insertId`)
  // reaches the caller as text, like the row it names.
  it("an inserted long id reads as its text", async () => {
    const { table, adapter } = tableOf(fx.EkItem);
    adapter.generatedId = 9007199254740993n;
    const result = await table.insertOne({
      big: "1",
      price: "1",
      score: 1,
      parts: { amount: "1", count: "1" },
    });
    expect(result.insertedId).toBe("9007199254740993");
  });
});

describe("writes — strings as given, the adapter after the core step", () => {
  // Why: Q1 — no canonicalization on write: "12.50" and a 20-digit decimal reach the adapter
  // exactly as written; a long beyond 2^53 too.
  it("writes decimal and long text untouched", async () => {
    const { table, adapter } = tableOf(fx.EkItem);
    await table.insertOne({
      big: MAX,
      price: "12.50",
      score: 1,
      parts: { amount: "12345678901234567.89", count: MIN },
    });
    expect(inserted(adapter)).toMatchObject({
      big: MAX,
      price: "12.50",
      parts__amount: "12345678901234567.89",
      parts__count: MIN,
    });
  });

  // Why: the core step runs before the adapter's own toStorage (and after its fromStorage),
  // so an adapter encoding a long (MySQL / SQLite BigInt, Mongo Long) always gets canonical text.
  it("composes the adapter's formatter around the core step", async () => {
    class EncodingAdapter extends ExactMockAdapter {
      seen: unknown[] = [];
      formatValue(fd: TDbFieldMeta) {
        if (fd.designType !== "long") return undefined;
        return {
          toStorage: (v: unknown) => {
            this.seen.push(v);
            return typeof v === "string" ? BigInt(v) : v;
          },
          fromStorage: (v: unknown) => v,
        };
      }
    }
    const { table, adapter } = tableOf(fx.EkOnly, new EncodingAdapter());
    const filter = await sent(table, adapter, { id: { $in: [5, " +06", 7n] } });
    expect((adapter as EncodingAdapter).seen).toEqual(["5", "6", "7"]);
    expect(filter).toEqual({ id: { $in: [5n, 6n, 7n] } });
    const meta = table.getMetadata();
    expect(meta.fromStorageFormatters.get("id")(5n)).toBe("5");
  });
});

describe("filters — comparands by the field's type", () => {
  // Why: the adapter compares long text; a safe number, a bigint or lenient text all mean
  // the same value, so they reach it as one canonical text.
  it("long comparands become canonical text, $in included", async () => {
    const { table, adapter } = tableOf(fx.EkItem);
    expect(await sent(table, adapter, { big: 5 })).toEqual({ big: "5" });
    expect(await sent(table, adapter, { big: { $in: [5, 6n, " +07", MAX] } })).toEqual({
      big: { $in: ["5", "6", "7", MAX] },
    });
    expect(await sent(table, adapter, { big: { $gt: "9007199254740993" } })).toEqual({
      big: { $gt: "9007199254740993" },
    });
  });

  // Why: a decimal comparand is text for every engine — a number is written out, a string
  // is never rewritten (engines compare by value).
  it("decimal comparands are text, numbers written out", async () => {
    const { table, adapter } = tableOf(fx.EkItem);
    expect(await sent(table, adapter, { price: 1.5 })).toEqual({ price: "1.5" });
    expect(await sent(table, adapter, { price: { $in: ["1.50", 0.1] } })).toEqual({
      price: { $in: ["1.50", "0.1"] },
    });
  });

  // Why: E3 — MongoDB and memory compare by type, and uniqu keeps a URL literal a double
  // cannot hold as text: a numeric-string comparand of a `number` field must be a number.
  it("a numeric-string comparand of a number field becomes a number", async () => {
    const { table, adapter } = tableOf(fx.EkItem);
    expect(await sent(table, adapter, { score: "5" })).toEqual({ score: 5 });
    expect(await sent(table, adapter, { score: { $in: ["1", "2.5", 3] } })).toEqual({
      score: { $in: [1, 2.5, 3] },
    });
    expect(await sent(table, adapter, { score: { $gt: "1e3" } })).toEqual({ score: { $gt: 1000 } });
    expect(await sent(table, adapter, { title: "5" })).toEqual({ title: "5" });
  });

  // Why: a table with only decimal / long fields (no renames, no number field) must not take
  // the "nothing to translate" fast path — its comparands still need the core step.
  it("a table with only exact-kind fields still formats its filters", async () => {
    const { table, adapter } = tableOf(fx.EkOnly);
    expect(await sent(table, adapter, { id: 5, price: 2 })).toEqual({ id: "5", price: "2" });
  });

  // Why: nested document paths (MongoDB) carry exact leaves too.
  it("a nested document path gets the core step", async () => {
    const { table, adapter } = tableOf(fx.EkItem, new NestedMockAdapter() as ExactMockAdapter);
    expect(await sent(table, adapter, { "parts.count": 5, "parts.amount": 0.5 })).toEqual({
      "parts.count": "5",
      "parts.amount": "0.5",
    });
  });

  // Why: the guard refuses what is no int64 — one INVALID_QUERY instead of an engine error.
  it("the guard refuses non-integers, out-of-range values and patterns on a long", async () => {
    const { table } = tableOf(fx.EkItem);
    for (const value of ["1.5", 2 ** 53, "9223372036854775808", "-9223372036854775809", true]) {
      await expect(table.findMany({ filter: { big: value } }), String(value)).rejects.toMatchObject(
        {
          code: "INVALID_QUERY",
          errors: [
            {
              path: "big",
              message: expect.stringContaining("a 64-bit integer (integer string or safe integer)"),
            },
          ],
        },
      );
    }
    await expect(table.findMany({ filter: { big: { $regex: "^9" } } })).rejects.toMatchObject({
      code: "INVALID_QUERY",
    });
  });
});

describe("ids, defaults", () => {
  // Why: a long key part is canonical text (`GET /one/<id>`, composite keys) — an id that is
  // no int64 matches no row without a read.
  it("a long id resolves to its canonical text, or to no row", () => {
    const { table } = tableOf(fx.EkItem);
    expect(table.resolveIdFilter(MAX)).toEqual({ id: MAX });
    expect(table.resolveIdFilter(5)).toEqual({ id: "5" });
    expect(table.resolveIdFilter(" 007")).toEqual({ id: "7" });
    expect(table.resolveIdFilter("1.5")).toBeNull();
    expect(table.resolveIdFilter("9223372036854775808")).toBeNull();
  });

  // Why: JSON.parse rounds a long beyond 2^53 and drops a decimal's trailing zero.
  it("parseDefaultLiteral keeps long and decimal literals as text", () => {
    expect(parseDefaultLiteral("long", MAX)).toBe(MAX);
    expect(parseDefaultLiteral("decimal", "12.50")).toBe("12.50");
    expect(parseDefaultLiteral("number", "5")).toBe(5);
  });

  // Why: an applied default is the literal's exact text.
  it("applies long and decimal defaults as their text", async () => {
    const { table, adapter } = tableOf(fx.EkDefaults);
    await table.insertOne({ id: 1 });
    expect(inserted(adapter)).toMatchObject({
      big: MAX,
      price: "12.50",
    });
  });
});

describe("aggregate aliases — one kind classifier for reads and $having", () => {
  const sel = (fn: string, field: string, as = `${fn}_${field}`) => ({
    $fn: fn,
    $field: field,
    $as: as,
  });

  // Why: the kind table — sum keeps an exact kind, avg of a long is a decimal (fractional),
  // picks take the source's kind, counts and expressions are numbers.
  it("aliasKinds classifies every entry", () => {
    const { table } = tableOf(fx.EkItem);
    const meta = table.getMetadata();
    const kinds = aliasKinds(
      [
        "title",
        sel("count", "*", "n"),
        sel("countDistinct", "big", "nd"),
        sel("sum", "score", "s"),
        sel("sum", "price", "sp"),
        sel("sum", "big", "sb"),
        sel("avg", "score", "as"),
        sel("avg", "price", "ap"),
        sel("avg", "big", "ab"),
        sel("min", "big", "lo"),
        sel("first", "price", "fp"),
        sel("max", "title", "mt"),
        { $expr: { $op: "+", $args: ["score", 1] }, $as: "e" },
      ],
      (name) => fieldKind(meta.descriptorByPath.get(name)),
    );
    expect(Object.fromEntries(kinds)).toEqual({
      n: "number",
      nd: "number",
      s: "number",
      sp: "decimal",
      sb: "long",
      as: "number",
      ap: "decimal",
      ab: "decimal",
      lo: "long",
      fp: "decimal",
      e: "number",
    });
  });

  // Why: engines return aggregate values in their own types (PG NUMERIC text for a sum,
  // SQLite BigInt, MySQL DECIMAL) — each alias is coerced to what it holds.
  it("reads coerce each alias by its kind", async () => {
    const { table, adapter } = tableOf(fx.EkItem);
    adapter.aggregateResult = [
      {
        n: "3",
        s: 2n,
        sb: 2n ** 64n - 2n,
        sp: 12.5,
        ab: 2.5,
        lo: 5,
        fp: "1.50",
      },
    ];
    const [row] = await table.aggregate({
      controls: {
        $groupBy: [],
        $select: [
          sel("count", "*", "n"),
          sel("sum", "score", "s"),
          sel("sum", "big", "sb"),
          sel("sum", "price", "sp"),
          sel("avg", "big", "ab"),
          sel("min", "big", "lo"),
          sel("first", "price", "fp"),
        ],
        $rowOrder: { id: 1 },
      },
    });
    expect(row).toEqual({
      n: 3,
      s: 2,
      sb: "18446744073709551614",
      sp: "12.5",
      ab: "2.5",
      lo: "5",
      fp: "1.50",
    });
  });

  // Why: a decimal / long $having comparand through a JS number rounds past 15 digits — it
  // reaches the adapter as the kind's text, through its exactComparand hook; a number alias's
  // numeric string still becomes a number.
  it("$having: number aliases get numbers, exact aliases the kind's text through exactComparand", async () => {
    const { table, adapter } = tableOf(fx.EkItem);
    await table.aggregate({
      controls: {
        $groupBy: ["title"],
        $select: [
          "title",
          sel("count", "*", "n"),
          sel("sum", "big", "sb"),
          sel("sum", "price", "sp"),
          sel("first", "price", "fp"),
        ],
        $rowOrder: { id: 1 },
        $having: {
          n: { $gt: "2" },
          sb: { $gte: 9007199254740991 },
          sp: { $in: [5, "12345678901234567.89"] },
          fp: "1.50",
        },
      },
    });
    const query = adapter.calls.find((c) => c.method === "aggregate")!.args[0] as DbQuery;
    expect(query.controls.$having).toEqual({
      n: { $gt: 2 },
      sb: { $gte: { long: "9007199254740991" } },
      sp: { $in: [{ decimal: "5" }, { decimal: "12345678901234567.89" }] },
      fp: { decimal: "1.50" },
    });
  });

  // Why: the $having guard learns long — a fractional comparand of a long sum is refused.
  it("$having: a long alias refuses what is no int64", async () => {
    const { table } = tableOf(fx.EkItem);
    await expect(
      table.aggregate({
        controls: {
          $groupBy: [],
          $select: [sel("sum", "big", "sb")],
          $having: { sb: "1.5" },
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_QUERY" });
    await expect(
      table.aggregate({
        controls: {
          $groupBy: [],
          $select: [sel("min", "big", "mb")],
          $having: { mb: { $lt: "99999999999999999999" } },
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_QUERY" });
  });

  // Why: a sum of longs passes int64 on MongoDB and PostgreSQL (`sum(bigint)` is a decimal) —
  // its comparand takes any integer, beyond int64 too (passed through as text).
  it("$having: a long sum takes integer text beyond int64", async () => {
    const { table, adapter } = tableOf(fx.EkItem);
    await table.aggregate({
      controls: {
        $groupBy: [],
        $select: [sel("sum", "big", "sb")],
        $having: { sb: { $lt: "99999999999999999999", $gt: "-99999999999999999999" } },
      },
    });
    const query = adapter.calls.find((c) => c.method === "aggregate")!.args[0] as DbQuery;
    expect(query.controls.$having).toEqual({
      sb: { $lt: { long: "99999999999999999999" }, $gt: { long: "-99999999999999999999" } },
    });
  });

  // Why: Q5 — an inner sum of a long is exact text, no number: uniqu refuses an outer sum over
  // it; an outer condition on it compares the kind's text (exactComparand).
  it("two-level: an inner long sum is no number outside, and its comparands are exact", async () => {
    const { table, adapter } = tableOf(fx.EkItem);
    const inner = { $groupBy: ["title"], $select: ["title", sel("sum", "big", "total")] };
    await expect(
      table.aggregate({
        controls: { $from: inner, $groupBy: [], $select: [sel("sum", "total", "all")] },
      }),
    ).rejects.toMatchObject({ code: "INVALID_QUERY" });
    adapter.aggregateResult = [{ big: 2n }];
    const [row] = await table.aggregate({
      controls: {
        $from: inner,
        $groupBy: [],
        $select: [
          { $fn: "count", $field: "*", $where: { total: { $gt: 5 } }, $as: "big" },
          sel("max", "total", "top"),
        ],
        $having: { top: { $gt: MAX } },
      },
    });
    expect(row).toEqual({ big: 2 });
    const query = adapter.calls.find((c) => c.method === "aggregate")!.args[0] as DbQuery;
    expect(query.controls.$having).toEqual({ top: { $gt: { long: MAX } } });
    expect(adapter.comparands).toContainEqual(["long", "5"]);
  });
});

describe("the decimal / long fields of a document adapter (nested writes)", () => {
  // Why: a nested write is copied on the way to a changed leaf — the caller's object is
  // never touched — and a JSON value is never walked.
  it("formats nested leaves on write without touching the caller's payload", async () => {
    class NumberingAdapter extends NestedMockAdapter {
      formatValue(fd: TDbFieldMeta) {
        return fd.designType === "long"
          ? { toStorage: (v: unknown) => `L${String(v)}`, fromStorage: (v: unknown) => v }
          : undefined;
      }
    }
    const numbering = new NumberingAdapter();
    const { table } = tableOf(fx.EkItem, numbering as never);
    const parts = { amount: "1.50", count: "7" };
    const blob = { amount: "2.5" };
    await table.insertOne({ id: "1", big: "2", price: "1", score: 1, parts, blob });
    const data = inserted(numbering);
    expect(data.parts).toEqual({ amount: "1.50", count: "L7" });
    expect(data.big).toBe("L2");
    expect(parts).toEqual({ amount: "1.50", count: "7" });
    expect(data.blob).toEqual(blob);
  });
});
