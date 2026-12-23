import { describe, it, expect, beforeAll } from "vite-plus/test";

import { defineAnnotatedType as $ } from "@atscript/typescript/utils";

import {
  INTEGER_REGEX_OP,
  describeFulltext,
  searchPrefixBounds,
  searchTermInteger,
  searchTermIntegerRanges,
  splitFulltextFields,
} from "../index";
import { rewritePatterns } from "../query/integer-regex";
import { computeTableSnapshot } from "../schema/schema-hash";
import { DbSpace } from "../table/db-space";
import type { AtscriptDbTable } from "../table/db-table";
import { searchMemberKind } from "../shared/search-fields";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/numeric-search.as");
});

class RelAdapter extends MockAdapter {
  override supportsRelationFilters(): boolean {
    return true;
  }
}

function tableOf(type: any, adapter: MockAdapter = new RelAdapter()) {
  const table = new DbSpace(() => adapter).getTable(type) as AtscriptDbTable;
  table.getMetadata();
  return { table, adapter };
}

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; errors: Array<{ path: string; message: string }> };
  }
  throw new Error("expected rejection");
}

describe("searchTermInteger", () => {
  it.each([
    ["2946", 2946],
    [" 2946 ", 2946],
    ["0", 0],
    ["-12", -12],
    ["9007199254740991", 9007199254740991],
  ])("%j → %j", (term, expected) => {
    expect(searchTermInteger(term)).toBe(expected);
  });

  it.each([
    "02946",
    "+5",
    "-0",
    "1.0",
    "1e3",
    "9007199254740992",
    "12 34",
    "",
    "  ",
    "abc",
    "invoice 2946",
    "١٢٣",
  ])("%j → undefined", (term) => {
    expect(searchTermInteger(term)).toBeUndefined();
  });
});

describe("searchTermIntegerRanges", () => {
  const MAX = Number.MAX_SAFE_INTEGER;
  const UNBOUNDED = { min: 0, max: MAX };

  // Why: the common case (a fixed-width code) is one index range, not a special case.
  it("a fixed band gives one range", () => {
    expect(searchTermIntegerRanges("180", { min: 10000, max: 39999 })).toEqual([
      { min: 18000, max: 18099 },
    ]);
    expect(searchTermIntegerRanges("3", { min: 10000, max: 39999 })).toEqual([
      { min: 30000, max: 39999 },
    ]);
  });

  // Why: the loop stops at the safe-integer bound — at most 16 ranges, none past MAX_SAFE_INTEGER.
  it("an unbounded field gives one range per length up to 16 digits, the last clamped", () => {
    const one = searchTermIntegerRanges("1", UNBOUNDED);
    expect(one).toHaveLength(16);
    expect(one[0]).toEqual({ min: 1, max: 1 });
    expect(one[1]).toEqual({ min: 10, max: 19 });
    expect(one.at(-1)).toEqual({ min: 1e15, max: 2e15 - 1 });
    const nine = searchTermIntegerRanges("9", UNBOUNDED);
    expect(nine).toHaveLength(16);
    expect(nine.at(-1)).toEqual({ min: 9e15, max: MAX });
  });

  // Why: @expect.max both drops whole decades and cuts the last one.
  it("the upper bound prunes and clamps", () => {
    expect(searchTermIntegerRanges("5", { min: 0, max: 5500 })).toEqual([
      { min: 5, max: 5 },
      { min: 50, max: 59 },
      { min: 500, max: 599 },
      { min: 5000, max: 5500 },
    ]);
    expect(searchTermIntegerRanges("6", { min: 0, max: 5500 })).toEqual([
      { min: 6, max: 6 },
      { min: 60, max: 69 },
      { min: 600, max: 699 },
    ]);
  });

  // Why: only a digits-only term without a leading zero denotes a decimal prefix.
  it.each([
    ["0", [{ min: 0, max: 0 }]],
    ["007", []],
    ["00", []],
    ["-12", []],
    ["+12", []],
    ["12a", []],
    ["1 2", []],
    ["1.5", []],
    ["", []],
    ["١٢", []],
  ])("%j → %j (unbounded)", (term, expected) => {
    expect(searchTermIntegerRanges(term, UNBOUNDED)).toEqual(expected);
  });

  it("trims the term", () => {
    expect(searchTermIntegerRanges(" 12 ", { min: 0, max: 200 })).toEqual([
      { min: 12, max: 12 },
      { min: 120, max: 129 },
    ]);
  });

  // Why: a term longer than the upper bound's digits, or past the safe range, matches nothing.
  it("an over-long term gives no ranges", () => {
    expect(searchTermIntegerRanges("123456", { min: 10000, max: 39999 })).toEqual([]);
    expect(searchTermIntegerRanges("90071992547409920", UNBOUNDED)).toEqual([]);
    expect(searchTermIntegerRanges("9".repeat(400), UNBOUNDED)).toEqual([]);
    expect(searchTermIntegerRanges("9007199254740991", UNBOUNDED)).toEqual([
      { min: MAX, max: MAX },
    ]);
  });

  // Why: negative values never prefix-match — a sized integer's negative lower bound is clamped to 0.
  it("a lower bound below 0 is clamped to 0", () => {
    expect(searchTermIntegerRanges("0", { min: -32768, max: 32767 })).toEqual([{ min: 0, max: 0 }]);
    const ranges = searchTermIntegerRanges("3", { min: -32768, max: 32767 });
    expect(ranges[0]).toEqual({ min: 3, max: 3 });
    expect(ranges.every((r) => r.min >= 0)).toBe(true);
    expect(searchTermIntegerRanges("0", { min: 1, max: 99 })).toEqual([]);
  });

  // Why: the arithmetic equals the definition (decimal text starts with the term) on every value.
  it("matches String(v).startsWith(term) over small domains, disjoint and ascending", () => {
    const bounds = [
      { min: 0, max: 5000 },
      { min: -300, max: 4321 },
      { min: 1000, max: 3999 },
      { min: 17, max: 2048 },
      { min: 0, max: 9 },
    ];
    const terms = [
      "0",
      "1",
      "2",
      "4",
      "9",
      "10",
      "12",
      "19",
      "20",
      "42",
      "99",
      "100",
      "204",
      "4321",
    ];
    for (const b of bounds) {
      for (const term of terms) {
        const ranges = searchTermIntegerRanges(term, b);
        for (let i = 1; i < ranges.length; i++) {
          expect(ranges[i]!.min).toBeGreaterThan(ranges[i - 1]!.max);
        }
        for (let v = b.min; v <= b.max; v++) {
          const hit = ranges.some((r) => r.min <= v && v <= r.max);
          expect(hit, `${term} on ${v} within ${JSON.stringify(b)}`).toBe(
            v >= 0 && String(v).startsWith(term),
          );
        }
      }
    }
  });

  // Why: an exact member is the one-range case of the same helper.
  it("without prefix bounds: the one range of the whole number", () => {
    expect(searchTermIntegerRanges("2946")).toEqual([{ min: 2946, max: 2946 }]);
    expect(searchTermIntegerRanges("-12")).toEqual([{ min: -12, max: -12 }]);
    expect(searchTermIntegerRanges("02946")).toEqual([]);
    expect(searchTermIntegerRanges("abc")).toEqual([]);
  });
});

describe("searchPrefixBounds", () => {
  // Why: the bounds come from the field's metadata — its own @expect.min/max, a sized primitive's, else 0 … MAX_SAFE_INTEGER.
  it("reads the bounds of 'prefix' fields only", () => {
    const { table } = tableOf(fx.NsrPrefix);
    const flat = table.getMetadata().flatMap;
    expect(searchPrefixBounds(flat.get("code"))).toEqual({ min: 10000, max: 39999 });
    expect(searchPrefixBounds(flat.get("small"))).toEqual({ min: -32768, max: 32767 });
    expect(searchPrefixBounds(flat.get("serial"))).toEqual({
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    });
    expect(searchPrefixBounds(flat.get("refNo"))).toBeUndefined();
    expect(searchPrefixBounds(flat.get("title"))).toBeUndefined();
  });

  // Why: a view column carries its own 'prefix'; the source's @expect.min/max reach it through the ref.
  it("a view column: its own 'prefix', the source's bounds", () => {
    tableOf(fx.NsrPrefix);
    const view = new DbSpace(() => new RelAdapter()).getView(fx.NsrPrefixView);
    const flat = view.getMetadata().flatMap;
    expect(searchPrefixBounds(flat.get("code"))).toEqual({ min: 10000, max: 39999 });
    expect(searchPrefixBounds(flat.get("small"))).toBeUndefined();
  });

  // Why: a `T | null` field's bounds are its own @expect.min/max, else those of T (a sized integer's).
  it("a `T | null` field: its own bounds, else T's", () => {
    const flat = tableOf(fx.NsrNullable).table.getMetadata().flatMap;
    expect(searchPrefixBounds(flat.get("code"))).toEqual({ min: 10000, max: 39999 });
    expect(searchPrefixBounds(flat.get("small"))).toEqual({ min: -32768, max: 32767 });
    expect(searchPrefixBounds(flat.get("refNo"))).toBeUndefined();
  });
});

describe("searchMemberKind (runtime mirror)", () => {
  it("classifies the fixture fields", () => {
    const { table } = tableOf(fx.NsrFallback);
    const flat = table.getMetadata().flatMap;
    expect(searchMemberKind(flat.get("title"))).toBe("text");
    expect(searchMemberKind(flat.get("refNo"))).toBe("integer");
    expect(searchMemberKind(flat.get("tag"))).toBe("integer"); // number + @expect.int
    expect(searchMemberKind(flat.get("amount"))).toEqual({
      problem: expect.stringMatching(/floating-point number/),
    });
  });

  // Why: a nullable T is a T — the one value member of `T | null` gives the kind; a union of
  // two value types stays text.
  it("reads the T of a `T | null` field", () => {
    const meta = tableOf(fx.NsrNullable).table.getMetadata();
    const fd = (path: string) => meta.fieldDescriptors.find((f) => f.path === path)!.type;
    for (const type of [meta.flatMap.get.bind(meta.flatMap), fd]) {
      expect(searchMemberKind(type("code"))).toBe("integer");
      expect(searchMemberKind(type("refNo"))).toBe("integer");
      expect(searchMemberKind(type("small"))).toBe("integer");
      expect(searchMemberKind(type("note"))).toBe("text");
      expect(searchMemberKind(type("mixed"))).toBe("text");
    }
  });
});

describe("fulltext integer members — metadata", () => {
  it("flags integer members and keeps them in the index fields", () => {
    const { table } = tableOf(fx.NsrNative);
    const index = [...table.indexes.values()].find((i) => i.type === "fulltext")!;
    expect(index.fields.map((f) => [f.name, f.integer === true])).toEqual([
      ["title", false],
      ["refNo", true],
      ["altRefNo", true],
    ]);
    const { text, integer } = splitFulltextFields(index);
    expect(text.map((f) => f.name)).toEqual(["title"]);
    expect(integer.map((f) => f.name)).toEqual(["refNo", "altRefNo"]);
  });

  // Why: native search reads the prefix marker and bounds off the index member — only a 'prefix'
  // field carries them; a nullable integer member is an integer member (never in the text index).
  it.each(["NsrPrefix", "NsrNullable"])(
    "marks a 'prefix' member with its bounds, an exact member without (%s)",
    (name) => {
      const { table } = tableOf(fx[name]);
      const index = [...table.indexes.values()].find((i) => i.type === "fulltext")!;
      expect(index.fields.map((f) => [f.name, f.integer, f.prefix])).toEqual([
        ["title", undefined, undefined],
        ["code", true, { min: 10000, max: 39999 }],
        ["refNo", true, undefined],
      ]);
      expect(splitFulltextFields(index).text.map((f) => f.name)).toEqual(["title"]);
    },
  );

  // Why: /meta names how each integer member matches.
  it("describes a prefix member next to an exact one", () => {
    const { table } = tableOf(fx.NsrPrefix);
    const index = [...table.indexes.values()].find((i) => i.type === "fulltext")!;
    expect(describeFulltext(index, (names) => `text(${names})`)).toBe(
      "text(title) + number prefix on code + exact number on refNo",
    );
  });

  it("flags an integer-only index on the primary key", () => {
    const { table } = tableOf(fx.NsrCode);
    const index = [...table.indexes.values()].find((i) => i.type === "fulltext")!;
    expect(index.fields.map((f) => f.integer)).toEqual([true]);
  });
});

describe("schema snapshot", () => {
  it("carries `integer` only on integer members", () => {
    const { table } = tableOf(fx.NsrNative);
    const snapshot = computeTableSnapshot(table);
    const ft = (snapshot as any).indexes.find((i: any) => i.type === "fulltext");
    expect(ft.fields).toEqual([
      { name: "title", sort: "asc" },
      { name: "refNo", sort: "asc", integer: true },
      { name: "altRefNo", sort: "asc", integer: true },
    ]);
    const plain = (snapshot as any).indexes.find((i: any) => i.type === "plain");
    expect(plain.fields[0]).not.toHaveProperty("integer");
  });
});

describe("base syncIndexesWithDiff — integer-only fulltext", () => {
  class Probe extends MockAdapter {
    run(opts: any) {
      return this.syncIndexesWithDiff(opts);
    }
  }

  it("never creates the integer-only index and drops a stale physical one", async () => {
    const adapter = new Probe();
    tableOf(fx.NsrCode, adapter);
    const ftKey = [...adapter["_table"].indexes.values()].find((i) => i.type === "fulltext")!.key;
    const created: string[] = [];
    const dropped: string[] = [];
    await adapter.run({
      listExisting: async () => [{ name: ftKey }],
      createIndex: async (index: { key: string }) => void created.push(index.key),
      dropIndex: async (name: string) => void dropped.push(name),
    });
    expect(created).toEqual([]);
    expect(dropped).toContain(ftKey);
  });

  it("still creates a fulltext index that has a text member", async () => {
    const adapter = new Probe();
    tableOf(fx.NsrNative, adapter);
    const created: string[] = [];
    await adapter.run({
      listExisting: async () => [],
      createIndex: async (index: { type: string }) => void created.push(index.type),
      dropIndex: async () => {},
    });
    expect(created).toContain("fulltext");
  });

  // Adapters built against <= 0.1.161 pass these instead of `skipIndex`
  it("honors the deprecated shouldSkipType / warnUnsupportedTypes options", async () => {
    for (const legacy of [
      { shouldSkipType: (type: string) => type === "fulltext" },
      { warnUnsupportedTypes: { adapter: "legacy", types: ["fulltext"] } },
    ]) {
      const adapter = new Probe();
      tableOf(fx.NsrNative, adapter);
      const warned: string[] = [];
      const probe = adapter as any;
      probe.logger = { ...probe.logger, warn: (msg: string) => void warned.push(msg) };
      const created: string[] = [];
      await adapter.run({
        listExisting: async () => [],
        createIndex: async (index: { type: string }) => void created.push(index.type),
        dropIndex: async () => {},
        ...legacy,
      });
      expect(created).not.toContain("fulltext");
      expect(created.length).toBeGreaterThan(0);
      expect(warned.some((m) => m.startsWith("[legacy] fulltext index"))).toBe(
        "warnUnsupportedTypes" in legacy,
      );
    }
  });

  it("a `null` skipIndex verdict wins over the deprecated options", async () => {
    const adapter = new Probe();
    tableOf(fx.NsrNative, adapter);
    const warned: string[] = [];
    const probe = adapter as any;
    probe.logger = { ...probe.logger, warn: (msg: string) => void warned.push(msg) };
    const created: string[] = [];
    const legacyAsked: string[] = [];
    await adapter.run({
      listExisting: async () => [],
      createIndex: async (index: { type: string }) => void created.push(index.type),
      dropIndex: async () => {},
      skipIndex: (index: { type: string }) => (index.type === "fulltext" ? null : undefined),
      shouldSkipType: (type: string) => {
        legacyAsked.push(type);
        return false;
      },
      warnUnsupportedTypes: { adapter: "legacy", types: ["fulltext"] },
    });
    expect(created).not.toContain("fulltext");
    expect(created.length).toBeGreaterThan(0);
    // skipped silently: no legacy warning, and the legacy callback never consulted for it
    expect(warned.filter((m) => m.includes("fulltext index"))).toEqual([]);
    expect(legacyAsked).not.toContain("fulltext");
  });
});

describe("$regex on integer fields — value guard", () => {
  it("accepts $regex and a bare RegExp on integers (number.int, @expect.int)", async () => {
    const { table } = tableOf(fx.NsrFallback);
    await table.findMany({ filter: { refNo: { $regex: "^29" } } } as any);
    await table.findMany({ filter: { refNo: /^29/ } } as any);
    await table.findMany({ filter: { tag: { $regex: "7" } } } as any);
  });

  it("refuses $regex on a float with the new wording", async () => {
    const { table } = tableOf(fx.NsrFallback);
    const err = await rejection(table.findMany({ filter: { amount: { $regex: "5" } } } as any));
    expect(err.code).toBe("INVALID_QUERY");
    expect(err.errors[0]!.message).toMatch(/needs a string or integer field/);
  });

  it("refuses the internal operator from a caller", async () => {
    const { table } = tableOf(fx.NsrFallback);
    const err = await rejection(
      table.findMany({ filter: { refNo: { [INTEGER_REGEX_OP]: "5" } } } as any),
    );
    expect(err.code).toBe("INVALID_QUERY");
    expect(err.errors[0]!.message).toMatch(/is internal — use \$regex/);
  });

  it("hands the adapter the internal operator under the physical key", async () => {
    const { table, adapter } = tableOf(fx.NsrFallback);
    await table.findMany({ filter: { refNo: { $regex: "^29" }, title: { $regex: "x" } } } as any);
    const sent = adapter.calls.find((c) => c.method === "findMany")!.args[0].filter;
    expect(sent).toEqual({ refNo: { [INTEGER_REGEX_OP]: "^29" }, title: { $regex: "x" } });
  });

  it("also rewrites on a document adapter", async () => {
    const { table, adapter } = tableOf(fx.NsrFallback, new NestedMockAdapter());
    await table.findMany({ filter: { refNo: /9/ } } as any);
    const sent = adapter.calls.find((c) => c.method === "findMany")!.args[0].filter;
    expect(sent).toEqual({ refNo: { [INTEGER_REGEX_OP]: /9/ } });
  });
});

describe("$regex on integer aggregates — $having", () => {
  const having = async (select: object[], $having: object, $groupBy = ["title", "tag"]) => {
    const { table, adapter } = tableOf(fx.NsrFallback);
    await table.aggregate({
      filter: {},
      controls: { $groupBy, $select: select, $having },
    } as any);
    return adapter.calls.find((c) => c.method === "aggregate")!.args[0].controls.$having;
  };
  const max = (field: string, as: string) => ({ $fn: "max", $field: field, $as: as });

  it("hands the adapter the internal operator for an alias and a $groupBy key of an integer", async () => {
    expect(
      await having([max("refNo", "top")], {
        top: { $regex: "^29" },
        tag: /7/,
        title: { $regex: "x" },
      }),
    ).toEqual({
      top: { [INTEGER_REGEX_OP]: "^29" },
      tag: { [INTEGER_REGEX_OP]: /7/ },
      title: { $regex: "x" },
    });
    expect(await having([max("refNo", "top")], { $not: { top: { $ne: /1/ } } })).toEqual({
      $not: { $not: { top: { [INTEGER_REGEX_OP]: /1/ } } },
    });
  });

  it("reads an alias that shadows a field as the alias", async () => {
    expect(await having([max("title", "refNo")], { refNo: /x/ })).toEqual({
      refNo: { $regex: /x/ },
    });
    expect(await having([max("refNo", "title")], { title: /1/ }, ["tag"])).toEqual({
      title: { [INTEGER_REGEX_OP]: /1/ },
    });
  });
});

describe("rewritePatterns", () => {
  const meta = () => tableOf(fx.NsrFallback).table.getMetadata();

  it("walks $and / $or / $not and keeps other operators", () => {
    const out = rewritePatterns(
      {
        $and: [
          { refNo: { $regex: "1", $ne: 5 } },
          { $or: [{ tag: /2/ }, { $not: { refNo: { $regex: "3" } } }] },
        ],
      } as any,
      meta(),
    );
    expect(out).toEqual({
      $and: [
        { refNo: { [INTEGER_REGEX_OP]: "1", $ne: 5 } },
        {
          $or: [
            { tag: { [INTEGER_REGEX_OP]: /2/ } },
            { $not: { refNo: { [INTEGER_REGEX_OP]: "3" } } },
          ],
        },
      ],
    });
  });

  it("leaves string fields and returns the same object when nothing changes", () => {
    const filter = {
      title: { $regex: "x" },
      refNo: 5,
      $or: [{ title: { $regex: "/a/i" } }],
    } as any;
    expect(rewritePatterns(filter, meta())).toBe(filter);
  });

  it("does not mutate its input", () => {
    const filter = { refNo: { $regex: "1" } } as any;
    rewritePatterns(filter, meta());
    expect(filter).toEqual({ refNo: { $regex: "1" } });
  });
});

/** The refusal of `'prefix'` on an array field or a field inside an array. */
const inArray = (path: string) =>
  `@db.column.searchable 'prefix' on "${path}" is an array or sits inside one — a prefix range is a $gte/$lte pair, which two different elements of the array can meet`;
const int = () => $().designType("number").tags("int", "number");
/** `T | null` of a hand-built member. */
const nullable = (member: any) => $("union").item(member.$type).item($().designType("null").$type);

describe("metadata build refuses unsupported members (pre-compiled types)", () => {
  /** A hand-built model standing in for stale JS built before the plugin refused these. */
  function model(extra: (t: any) => any) {
    class Stale {
      static __is_atscript_annotated_type = true;
      static type: any = {};
      static metadata = new Map();
      static id = "Stale";
    }
    const base = $("object", Stale as any).prop(
      "id",
      $().designType("number").tags("int", "number").annotate("meta.id", true).$type,
    );
    extra(base);
    base.annotate("db.table", "stale_items");
    return Stale;
  }

  const build = (type: any) => new DbSpace(() => new RelAdapter()).getTable(type).getMetadata();

  it("throws for a float fulltext member", () => {
    const type = model((t) =>
      t.prop(
        "price",
        $().designType("number").tags("number").annotate("db.index.fulltext", { name: "ft" }, true)
          .$type,
      ),
    );
    expect(() => build(type)).toThrow(/@db\.index\.fulltext on "price" is a floating-point number/);
  });

  it("throws for a timestamp searchable column", () => {
    const type = model((t) =>
      t.prop(
        "at",
        $().designType("number").tags("number", "timestamp").annotate("db.column.searchable", true)
          .$type,
      ),
    );
    expect(() => build(type)).toThrow(/@db\.column\.searchable on "at" is a timestamp/);
  });

  // Why: 'prefix' reads an integer's decimal text — the runtime mirrors the plugin's refusal.
  it("throws for 'prefix' on a string searchable column", () => {
    const type = model((t) =>
      t.prop("title", $().designType("string").annotate("db.column.searchable", "prefix").$type),
    );
    expect(() => build(type)).toThrow(
      `@db.column.searchable 'prefix' on "title" is not an integer — a string field matches the term as a substring (drop 'prefix')`,
    );
  });

  it("accepts 'prefix' on an integer searchable column", () => {
    const type = model((t) =>
      t.prop(
        "code",
        $().designType("number").tags("int", "number").annotate("db.column.searchable", "prefix")
          .$type,
      ),
    );
    expect(() => build(type)).not.toThrow();
  });

  // Why: a prefix range is a $gte/$lte pair — over an array two different elements can meet it.
  it.each([
    ["relational", () => new RelAdapter()],
    ["document", () => new NestedMockAdapter()],
  ])("throws for 'prefix' on a field inside an array of objects (%s)", (_, adapter) => {
    const type = model((t) =>
      t.prop(
        "items",
        $("array").of(
          $("object").prop("code", int().annotate("db.column.searchable", "prefix").$type).$type,
        ).$type,
      ),
    );
    expect(() => new DbSpace(adapter).getTable(type as any).getMetadata()).toThrow(
      inArray("items.code"),
    );
  });

  it("throws for 'prefix' on an array of integers", () => {
    const type = model((t) =>
      t.prop("codes", $("array").of(int().$type).annotate("db.column.searchable", "prefix").$type),
    );
    expect(() => build(type)).toThrow(inArray("codes"));
  });

  it("accepts 'prefix' on an integer in a nested object", () => {
    const type = model((t) =>
      t.prop(
        "detail",
        $("object").prop("code", int().annotate("db.column.searchable", "prefix").$type).$type,
      ),
    );
    expect(() => build(type)).not.toThrow();
  });

  // Why: a nullable T is a T — `number | null` is refused like `number`, `number.int | null` is
  // an integer (accepted with 'prefix', index-backed as a fulltext member).
  describe("`T | null` fields", () => {
    it.each(["db.column.searchable", "db.index.fulltext"])(
      "throws for a float `number | null` with %s",
      (ann) => {
        const type = model((t) =>
          t.prop(
            "price",
            nullable($().designType("number").tags("number")).annotate(
              ann as any,
              ann === "db.index.fulltext" ? { name: "ft" } : true,
              ann === "db.index.fulltext",
            ).$type,
          ),
        );
        expect(() => build(type)).toThrow(
          `@${ann} on "price" is a floating-point number — declare it number.int (or a sized integer), add @expect.int, or use @db.default.increment`,
        );
      },
    );

    it("accepts 'prefix' on `number.int | null`", () => {
      const type = model((t) =>
        t.prop("code", nullable(int()).annotate("db.column.searchable", "prefix").$type),
      );
      expect(() => build(type)).not.toThrow();
    });

    it("throws for an unindexed `number.int | null` fulltext member", () => {
      const type = model((t) =>
        t.prop("n", nullable(int()).annotate("db.index.fulltext", { name: "ft" }, true).$type),
      );
      expect(() => build(type)).toThrow(/"n" needs an index for its number match/);
    });

    it("throws for 'prefix' on a union of two value types", () => {
      const type = model((t) =>
        t.prop(
          "code",
          $("union")
            .item(int().$type)
            .item($().designType("string").$type)
            .annotate("db.column.searchable", "prefix").$type,
        ),
      );
      expect(() => build(type)).toThrow(
        `@db.column.searchable 'prefix' on "code" is not an integer — a string field matches the term as a substring (drop 'prefix')`,
      );
    });
  });

  it("throws for an unindexed integer fulltext member", () => {
    const type = model((t) =>
      t.prop(
        "n",
        $()
          .designType("number")
          .tags("int", "number")
          .annotate("db.index.fulltext", { name: "ft" }, true).$type,
      ),
    );
    expect(() => build(type)).toThrow(/"n" needs an index for its number match/);
  });

  it("an adapter-contributed unique field backs an integer fulltext member", () => {
    class UniqueAdapter extends RelAdapter {
      override getMetadataOverrides() {
        return { addUniqueFields: ["n"] };
      }
    }
    const type = model((t) =>
      t.prop(
        "n",
        $()
          .designType("number")
          .tags("int", "number")
          .annotate("db.index.fulltext", { name: "ft" }, true).$type,
      ),
    );
    const meta = new DbSpace(() => new UniqueAdapter()).getTable(type as any).getMetadata();
    const ft = [...meta.indexes.values()].find((i) => i.type === "fulltext")!;
    expect(ft.fields.find((f) => f.name === "n")?.integer).toBe(true);
  });

  it.each(["db.index.fulltext", "db.column.searchable"])(
    "throws for @db.writeOnly combined with %s",
    (ann) => {
      const type = model((t) =>
        t.prop(
          "secret",
          $()
            .designType("string")
            .annotate("db.writeOnly", true)
            .annotate(
              ann as any,
              ann === "db.index.fulltext" ? { name: "ft" } : true,
              ann === "db.index.fulltext",
            ).$type,
        ),
      );
      expect(() => build(type)).toThrow(
        /@db\.writeOnly cannot coexist with @db\.(index\.fulltext|column\.searchable) on "secret"/,
      );
    },
  );
});
