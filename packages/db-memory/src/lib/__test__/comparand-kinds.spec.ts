import type { DbSpace } from "@atscript/db";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { buildMemoryPredicate } from "@atscript/db/rows";
import { caught, createTestSpace, prepareFixtures } from "./test-utils";

// An accepted comparand is made a value of its field's kind before the engine
// compares it, so a filter answers the same rows on every adapter.
// SQLite's half: db-sqlite's `comparand-kinds.spec`.

let fx: Record<string, any>;
let space: DbSpace;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/comparand-kinds.as");
});

const AT = Date.UTC(2026, 0, 2);
const ROWS = [
  {
    id: 1,
    code: "123",
    kind: "5",
    active: true,
    note: "true",
    at: AT,
    n: 5,
    big: "5",
    either: AT,
    tags: ["7", "x"],
    flags: [true],
    longs: ["9007199254740993", "5"],
  },
  {
    id: 2,
    code: "5abc",
    kind: "a",
    active: false,
    at: AT + 1000,
    n: 6,
    big: "6",
    tags: [],
    flags: [false],
    longs: [],
  },
];

beforeEach(async () => {
  space = createTestSpace();
  await space.getTable(fx.CkItem).insertMany(ROWS);
});

const ids = async (filter: unknown) =>
  (
    await space.getTable(fx.CkItem).findMany({ filter, controls: { $sort: { id: 1 } } } as never)
  ).map((r) => (r as { id: number }).id);

describe("[memory] comparands by the field's kind", () => {
  it("text fields: a number, boolean or bigint is its text", async () => {
    expect(await ids({ code: 123 })).toEqual([1]);
    expect(await ids({ code: 123n })).toEqual([1]);
    expect(await ids({ code: 5 })).toEqual([]);
    expect(await ids({ code: { $in: [123, 5] } })).toEqual([1]);
    expect(await ids({ code: { $nin: [123] } })).toEqual([2]);
    expect(await ids({ code: { $ne: 123 } })).toEqual([2]);
    expect(await ids({ note: true })).toEqual([1]);
    expect(await ids({ kind: 5 })).toEqual([1]);
    expect(await ids({ tags: 7 })).toEqual([1]);
  });

  it("boolean fields: 0 / 1", async () => {
    expect(await ids({ active: 1 })).toEqual([1]);
    expect(await ids({ active: { $ne: 0 } })).toEqual([1]);
    expect(await ids({ active: { $in: [0] } })).toEqual([2]);
    expect(await ids({ active: { $nin: [0, 1] } })).toEqual([]);
    expect(await ids({ flags: 1 })).toEqual([1]);
  });

  it("number fields: a Date is its epoch milliseconds; other kinds refuse one", async () => {
    expect(await ids({ at: new Date(AT) })).toEqual([1]);
    expect(await ids({ at: { $gte: new Date(AT + 1) } })).toEqual([2]);
    expect(await ids({ at: { $in: [new Date(AT)] } })).toEqual([1]);
    for (const filter of [
      { code: new Date(AT) },
      { active: new Date(AT) },
      { at: new Date(NaN) },
    ]) {
      expect((await caught(ids(filter))).code).toBe("INVALID_QUERY");
    }
  });

  it("number fields: a bigint is its number; a union with a number member takes a Date", async () => {
    expect(await ids({ n: 5n })).toEqual([1]);
    expect(await ids({ n: { $gt: 5n } })).toEqual([2]);
    expect(await ids({ n: { $in: [6n] } })).toEqual([2]);
    expect(await ids({ either: new Date(AT) })).toEqual([1]);
    expect(await ids({ either: { $gte: new Date(AT) } })).toEqual([1]);
  });

  it("long[] elements: canonical text", async () => {
    expect(await ids({ longs: 5 })).toEqual([1]);
    expect(await ids({ longs: { $in: ["+009007199254740993"] } })).toEqual([1]);
  });

  it("$where and $having take the same step", async () => {
    const rows = await space.getTable(fx.CkItem).aggregate({
      filter: {},
      controls: {
        $groupBy: ["active"],
        $select: [
          "active",
          { $fn: "count", $field: "*", $as: "n", $where: { code: 123 } },
          { $fn: "max", $field: "code", $as: "top" },
          { $fn: "max", $field: "active", $as: "on" },
        ],
        $having: { active: 1, top: 123, on: { $in: [1] } },
      },
    } as never);
    expect(rows).toEqual([{ active: true, n: 1, top: "123", on: true }]);
  });
});

describe("[memory] RegExp comparands", () => {
  it("bare and under $eq match, under $ne negate", async () => {
    expect(await ids({ code: /^1/ })).toEqual([1]);
    expect(await ids({ code: { $eq: /^1/ } })).toEqual([1]);
    expect(await ids({ code: { $ne: /^1/ } })).toEqual([2]);
    expect(await ids({ code: { $ne: /^1/, $regex: "abc" } })).toEqual([2]);
    expect(await ids({ code: { $eq: /3$/, $regex: "^1" } })).toEqual([1]);
    expect(await ids({ n: { $ne: 5 }, code: { $ne: /^1/ } })).toEqual([2]);
  });

  it("is no list item and no range bound", async () => {
    for (const filter of [
      { code: { $in: [/a/] } },
      { code: { $nin: ["x", /a/] } },
      { code: { $gt: /a/ } },
    ]) {
      expect((await caught(ids(filter))).code).toBe("INVALID_QUERY");
    }
  });

  it("g and y keep no position between rows", async () => {
    await space.getTable(fx.CkItem).insertMany([
      { ...ROWS[0], id: 3, code: "124" },
      { ...ROWS[0], id: 4, code: "125" },
    ]);
    expect(await ids({ code: /^1/g })).toEqual([1, 3, 4]);
    expect(await ids({ code: { $regex: "/^1/gi" } })).toEqual([1, 3, 4]);
    expect(ROWS.map(buildMemoryPredicate({ code: /\d/y } as never))).toEqual([true, true]);
  });
});

describe("[memory] refused patterns", () => {
  const REFUSED = [
    "(a+)+$",
    "^(.|.)*Z$",
    "(?:a|b){2,}",
    "((x+)y)*",
    "([a-z]+\\d?)+",
    "(a?){0000000000000000000000001,}",
    "(a+){25}",
    "^(a+){10}$",
    "(a|b){1,6}",
    "((a+){3}){2}",
  ];
  const ACCEPTED = [
    "^Ams",
    "Station$",
    "/amster/i",
    "^(foo|bar)$",
    "(ab)+",
    "(\\d{3}-)+",
    "(a|b)?",
    "(a+){1,3}",
    "(\\d{1,3}\\.){3}",
    "(a+){5}",
    "((a+){2}){2}",
    "(ab){30}",
    "((ab){30}){30}",
    "\\d{1,20}",
    "[(a+)+]",
    "\\(a+\\)+",
    "a.*b.*c",
    "(?<y>\\d+)-(?<m>\\d+)",
  ];

  it("a repeated group with a choice inside, or one that does not compile, is INVALID_QUERY", async () => {
    for (const pattern of [...REFUSED, "(", "[a", "a{2,1}"]) {
      const error = await caught(ids({ code: { $regex: pattern } }));
      expect([pattern, error.code, error.errors[0]!.path]).toEqual([
        pattern,
        "INVALID_QUERY",
        "code",
      ]);
      expect(() => buildMemoryPredicate({ code: { $regex: pattern } } as never)).toThrow(/code/);
    }
  });

  it("ordinary patterns run", async () => {
    for (const pattern of ACCEPTED) {
      expect(
        () => buildMemoryPredicate({ code: { $regex: pattern } } as never),
        pattern,
      ).not.toThrow();
    }
    const rows = [{ code: "Amsterdam Central Station" }];
    expect(
      rows.filter(buildMemoryPredicate({ code: { $regex: "/^amster/i" } } as never)),
    ).toHaveLength(1);
  });
});

describe("[memory] malformed queries from code are INVALID_QUERY", () => {
  it("logical operators and lists without an operand", async () => {
    for (const filter of [
      { $or: undefined },
      { $and: 5 },
      { $or: [undefined] },
      { $not: null },
      { code: { $in: undefined } },
      { code: { $nin: null } },
    ]) {
      expect((await caught(ids(filter))).code).toBe("INVALID_QUERY");
    }
  });

  it("$not: undefined is no condition, as any other absent value", async () => {
    expect(await ids({ $not: undefined })).toEqual([1, 2]);
    expect(await ids({ $not: undefined, code: "123" })).toEqual([1]);
    expect(await ids({ $and: [{ $not: undefined }, { n: 6 }] })).toEqual([2]);
  });

  it("$limit and $skip are integers from 0; 0 reads no row", async () => {
    const items = space.getTable(fx.CkItem);
    for (const value of [-1, 1.5, Number.NaN, 1e30, "5", null]) {
      for (const name of ["$limit", "$skip"]) {
        const controls = { [name]: value };
        const errors = await Promise.all([
          caught(items.findMany({ filter: {}, controls } as never)),
          caught(items.findManyWithCount({ filter: {}, controls } as never)),
          caught(
            items.aggregate({ filter: {}, controls: { $groupBy: ["code"], ...controls } } as never),
          ),
        ]);
        for (const error of errors) {
          expect([error.code, error.errors[0]!.path]).toEqual(["INVALID_QUERY", name]);
        }
      }
    }
    const none = { filter: {}, controls: { $limit: 0 } } as never;
    expect(await items.findMany(none)).toEqual([]);
    expect(await items.findManyWithCount(none)).toEqual({ data: [], count: 2 });
  });

  it("$having refuses $geoWithin and a relational predicate", async () => {
    const having = (condition: unknown) =>
      space.getTable(fx.CkItem).aggregate({
        filter: {},
        controls: { $groupBy: ["code"], $having: { code: condition } },
      } as never);
    for (const condition of [{ $geoWithin: { center: [0, 0], radius: 1 } }, { $some: { id: 1 } }]) {
      const error = await caught(having(condition));
      expect(error.code).toBe("INVALID_QUERY");
      expect(error.message).toMatch(/not supported in a condition/);
    }
  });
});

describe("[memory] @db.column names that are other fields' names", () => {
  const rename = async (type: unknown, row: any, patch: any) => {
    const table = space.getTable(type as never) as any;
    const id = row.id;
    await table.insertOne(row);
    expect(await table.findById(id)).toEqual(row);
    expect(await table.findMany({ filter: { ...row }, controls: {} })).toEqual([row]);
    const next = { ...row, ...patch };
    await table.replaceOne(next);
    expect(await table.findById(id)).toEqual(next);
    await table.updateOne({ id, ...row });
    expect(await table.findById(id)).toEqual(row);
  };

  it("a chain and a swap keep every value", async () => {
    await rename(fx.CkChain, { id: 1, title: "T", name: "N", plain: "p" }, { name: "N2" });
    await rename(fx.CkSwap, { id: 1, a: "A", b: "B" }, { a: "A2" });
    const [part] = await space
      .getTable(fx.CkSwap)
      .findMany({ filter: {}, controls: { $select: ["a"] } } as never);
    expect(part).toEqual({ a: "A" });
  });
});
