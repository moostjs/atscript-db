import { describe, it, expect } from "vite-plus/test";

import { DbError } from "@atscript/db";
import type { FilterExpr } from "@atscript/db";

import { buildMemoryPredicate, getPath } from "@atscript/db/rows";

/** Build the predicate and immediately apply it to `row`. */
function match(filter: FilterExpr, row: Record<string, unknown>): boolean {
  return buildMemoryPredicate(filter)(row);
}

/** The ids of the `docs` a filter matches. */
function idsOf(docs: Array<[number, Record<string, unknown>]>) {
  return (filter: FilterExpr) => docs.filter(([, row]) => match(filter, row)).map(([id]) => id);
}

describe("getPath", () => {
  it("getPath reads nested plain-object values and returns undefined for gaps (why: dot-path traversal)", () => {
    const row = { profile: { age: 30, city: "NYC" } };
    expect(getPath(row, "profile.age")).toBe(30);
    expect(getPath(row, "profile.city")).toBe("NYC");
    expect(getPath(row, "profile.missing")).toBeUndefined();
    expect(getPath(row, "missing.age")).toBeUndefined();
  });

  it("getPath does not descend into arrays (why: documented v1 limitation)", () => {
    const row = { tags: [{ name: "a" }] };
    expect(getPath(row, "tags.name")).toBeUndefined();
  });
});

describe("empty membership ($in: [] / $nin: [])", () => {
  const rows = [{ status: "open" }, { status: null }, {}];

  it("an empty $in matches no row, null and missing included", () => {
    const p = buildMemoryPredicate({ status: { $in: [] } });
    expect(rows.filter(p)).toEqual([]);
  });

  it("an empty $nin matches every row, null and missing included", () => {
    const p = buildMemoryPredicate({ status: { $nin: [] } });
    expect(rows.filter(p)).toEqual(rows);
  });

  it("composes: $not of an empty $in matches all; AND with another clause narrows", () => {
    expect(rows.filter(buildMemoryPredicate({ $not: { status: { $in: [] } } }))).toEqual(rows);
    expect(
      [
        { status: "a", p: 1 },
        { status: "b", p: 2 },
      ].filter(buildMemoryPredicate({ status: { $nin: [] }, p: 2 })),
    ).toEqual([{ status: "b", p: 2 }]);
  });
});

describe("empty / degenerate filters", () => {
  it("empty filter {} matches everything (why: absent expr → match-all)", () => {
    const p = buildMemoryPredicate({});
    expect(p({})).toBe(true);
    expect(p({ anything: 1 })).toBe(true);
  });

  it("{ $or: [] } matches nothing (why: empty disjunction is impossible, mirrors mongo _impossible)", () => {
    const p = buildMemoryPredicate({ $or: [] });
    expect(p({})).toBe(false);
    expect(p({ x: 1 })).toBe(false);
  });

  it("{ $and: [] } matches everything (why: empty conjunction is vacuously true)", () => {
    const p = buildMemoryPredicate({ $and: [] });
    expect(p({})).toBe(true);
  });
});

describe("$eq / $ne", () => {
  it("$eq matches equal scalars and rejects different/missing (why: strict value equality)", () => {
    expect(match({ name: "bob" }, { name: "bob" })).toBe(true);
    expect(match({ name: "bob" }, { name: "alice" })).toBe(false);
    expect(match({ name: "bob" }, {})).toBe(false);
  });

  it("$eq compares Dates by instant not identity (why: Date getTime() equality)", () => {
    const filter = { at: { $eq: new Date("2020-01-01T00:00:00Z") } } as FilterExpr;
    expect(match(filter, { at: new Date("2020-01-01T00:00:00Z") })).toBe(true);
    expect(match(filter, { at: new Date("2021-01-01T00:00:00Z") })).toBe(false);
  });

  it("$eq with a null value matches present-null AND a missing field (why: Mongo-like null model — null OR absent)", () => {
    // Bare `{ field: null }` shorthand.
    expect(match({ deleted: null }, { deleted: null })).toBe(true);
    expect(match({ deleted: null }, {})).toBe(true); // MISSING matches null
    expect(match({ deleted: null }, { deleted: 5 })).toBe(false);
    // Explicit `{ $eq: null }` operator form behaves identically.
    expect(match({ deleted: { $eq: null } } as FilterExpr, { deleted: null })).toBe(true);
    expect(match({ deleted: { $eq: null } } as FilterExpr, {})).toBe(true);
    expect(match({ deleted: { $eq: null } } as FilterExpr, { deleted: 5 })).toBe(false);
  });

  it("$eq null matches an absent NESTED path too (why: getPath → undefined == null)", () => {
    expect(match({ "profile.city": null }, { profile: {} })).toBe(true); // present-obj, absent key
    expect(match({ "profile.city": null }, {})).toBe(true); // whole path absent
    expect(match({ "profile.city": null }, { profile: { city: null } })).toBe(true);
    expect(match({ "profile.city": null }, { profile: { city: "NYC" } })).toBe(false);
  });

  it("$ne null matches ONLY a concrete present value, not null or missing (why: negation of the null model)", () => {
    expect(match({ deleted: { $ne: null } } as FilterExpr, { deleted: 5 })).toBe(true);
    expect(match({ deleted: { $ne: null } } as FilterExpr, { deleted: null })).toBe(false);
    expect(match({ deleted: { $ne: null } } as FilterExpr, {})).toBe(false); // missing → not matched
  });

  it("$eq with a bare RegExp value behaves as a regex match (why: Mongo bare-RegExp shorthand)", () => {
    expect(match({ name: /^bo/ }, { name: "bob" })).toBe(true);
    expect(match({ name: /^bo/ }, { name: "alice" })).toBe(false);
  });

  it("$eq with a bare RegExp does not match a missing/null field (why: null-guard, parity with $regex)", () => {
    expect(match({ name: /^bo/ }, {})).toBe(false);
    expect(match({ name: /^bo/ }, { name: null })).toBe(false);
  });

  it("$ne with a bare RegExp matches a missing/null field (why: strict negation of null-guarded $eq)", () => {
    expect(match({ name: { $ne: /^bo/ } } as FilterExpr, {})).toBe(true);
    expect(match({ name: { $ne: /^bo/ } } as FilterExpr, { name: null })).toBe(true);
  });

  it("$ne is the strict negation of $eq (why: complementary semantics)", () => {
    expect(match({ name: { $ne: "bob" } }, { name: "alice" })).toBe(true);
    expect(match({ name: { $ne: "bob" } }, { name: "bob" })).toBe(false);
  });

  it("$ne treats a missing field as not-equal → match (why: Mongo-like null/absence behavior)", () => {
    expect(match({ name: { $ne: "bob" } }, {})).toBe(true);
  });
});

describe("$gt / $gte / $lt / $lte", () => {
  it("orders numbers with JS semantics (why: plain numeric ordering)", () => {
    expect(match({ age: { $gt: 18 } }, { age: 21 })).toBe(true);
    expect(match({ age: { $gt: 18 } }, { age: 18 })).toBe(false);
    expect(match({ age: { $gte: 18 } }, { age: 18 })).toBe(true);
    expect(match({ age: { $lt: 18 } }, { age: 17 })).toBe(true);
    expect(match({ age: { $lte: 18 } }, { age: 18 })).toBe(true);
  });

  it("orders strings lexicographically (why: JS string ordering, no collation)", () => {
    expect(match({ name: { $gt: "b" } }, { name: "c" })).toBe(true);
    expect(match({ name: { $gt: "b" } }, { name: "a" })).toBe(false);
    expect(match({ name: { $lte: "m" } }, { name: "m" })).toBe(true);
  });

  it("orders Dates by instant (why: Date operands normalized via getTime())", () => {
    const filter = { at: { $gt: new Date("2020-01-01T00:00:00Z") } } as FilterExpr;
    expect(match(filter, { at: new Date("2021-01-01T00:00:00Z") })).toBe(true);
    expect(match(filter, { at: new Date("2019-01-01T00:00:00Z") })).toBe(false);
  });

  it("never matches a missing or null field (why: ordering against nullish is undefined → false)", () => {
    expect(match({ age: { $gt: 18 } }, {})).toBe(false);
    expect(match({ age: { $gt: 18 } }, { age: null })).toBe(false);
    expect(match({ age: { $lt: 18 } }, { age: null })).toBe(false);
  });

  it("never matches against a null operand (why: as on SQL and MongoDB — JS would read null as 0)", () => {
    for (const op of ["$gt", "$gte", "$lt", "$lte"]) {
      for (const age of [-5, 0, 21, "x", null]) {
        expect(match({ age: { [op]: null } } as FilterExpr, { age }), `${op} ${age}`).toBe(false);
      }
      expect(match({ age: { [op]: null } } as FilterExpr, {}), op).toBe(false);
    }
  });
});

describe("$in / $nin", () => {
  it("$in is true iff the field equals a member (why: membership over the array)", () => {
    expect(match({ role: { $in: ["admin", "user"] } }, { role: "user" })).toBe(true);
    expect(match({ role: { $in: ["admin", "user"] } }, { role: "guest" })).toBe(false);
  });

  it("$in matches Date and null members by value (why: reuses valuesEqual)", () => {
    const d = new Date("2020-01-01T00:00:00Z");
    expect(
      match({ at: { $in: [new Date("2020-01-01T00:00:00Z")] } } as FilterExpr, { at: d }),
    ).toBe(true);
    expect(match({ flag: { $in: [null] } }, { flag: null })).toBe(true);
  });

  it("$nin negates membership and is true for a missing field (why: absent field is 'not in')", () => {
    expect(match({ role: { $nin: ["admin"] } }, { role: "user" })).toBe(true);
    expect(match({ role: { $nin: ["admin"] } }, { role: "admin" })).toBe(false);
    expect(match({ role: { $nin: ["admin"] } }, {})).toBe(true);
  });
});

describe("scalar vs array field (Mongo containment)", () => {
  const row = { labels: ["bug", "ui"] };

  it("$eq / bare match when any element equals the scalar (why: Mongo array containment)", () => {
    expect(match({ labels: "bug" }, row)).toBe(true);
    expect(match({ labels: { $eq: "ui" } }, row)).toBe(true);
    expect(match({ labels: { $eq: "ops" } }, row)).toBe(false);
  });

  it("$ne is the exact negation (why: no element may equal)", () => {
    expect(match({ labels: { $ne: "bug" } }, row)).toBe(false);
    expect(match({ labels: { $ne: "ops" } }, row)).toBe(true);
  });

  it("$in matches when any element is in the list; $nin negates (why: containment)", () => {
    expect(match({ labels: { $in: ["ops", "ui"] } }, row)).toBe(true);
    expect(match({ labels: { $in: ["ops"] } }, row)).toBe(false);
    expect(match({ labels: { $nin: ["ops"] } }, row)).toBe(true);
    expect(match({ labels: { $nin: ["ui"] } }, row)).toBe(false);
  });

  it("an empty array contains nothing (why: no element equals)", () => {
    expect(match({ labels: { $eq: "bug" } }, { labels: [] })).toBe(false);
    expect(match({ labels: { $ne: "bug" } }, { labels: [] })).toBe(true);
  });

  it("$gt / $gte / $lt / $lte match when SOME element compares (why: not the whole array)", () => {
    const scores = { scores: [1, 9] };
    expect(match({ scores: { $gt: 5 } }, scores)).toBe(true);
    expect(match({ scores: { $lt: 5 } }, scores)).toBe(true);
    expect(match({ scores: { $gt: 9 } }, scores)).toBe(false);
    expect(match({ scores: { $gte: 9 } }, scores)).toBe(true);
    // each operator may match a different element, as in Mongo (no $elemMatch): 9 > 2, 1 < 8
    expect(match({ scores: { $gt: 2, $lt: 8 } }, scores)).toBe(true);
    expect(match({ scores: { $lte: 0 } }, scores)).toBe(false);
    expect(match({ scores: { $gt: 0 } }, { scores: [] })).toBe(false);
    expect(match({ scores: { $gt: 0 } }, { scores: [null, 3] })).toBe(true);
  });

  it("an anchored $regex matches one element — not the array's joined text", () => {
    expect(match({ labels: { $regex: /^ui$/ } }, row)).toBe(true);
    expect(match({ labels: { $regex: "^bug$" } }, row)).toBe(true);
    expect(match({ labels: { $regex: /^bug,/ } }, row)).toBe(false);
    expect(match({ labels: { $regex: /x/ } }, { labels: [] })).toBe(false);
  });

  it("a bare RegExp and $eq / $ne with a RegExp read the elements the same way", () => {
    expect(match({ labels: /^ui$/ } as FilterExpr, row)).toBe(true);
    expect(match({ labels: { $eq: /^ui$/ } } as FilterExpr, row)).toBe(true);
    expect(match({ labels: { $ne: /^ui$/ } } as FilterExpr, row)).toBe(false);
    expect(match({ labels: { $ne: /^ops$/ } } as FilterExpr, row)).toBe(true);
  });
});

describe("$size (array length, as on a real mongod)", () => {
  const ids = idsOf([
    [1, { tags: [] }],
    [2, { tags: ["a"] }],
    [3, { tags: ["a", "b"] }],
    [4, {}],
    [5, { tags: null }],
    [6, { tags: "ab" }],
  ]);

  it("matches an array of exactly that length; a missing, null or non-array value never matches", () => {
    expect(ids({ tags: { $size: 0 } })).toEqual([1]);
    expect(ids({ tags: { $size: 1 } })).toEqual([2]);
    expect(ids({ tags: { $size: 2 } })).toEqual([3]);
    expect(ids({ tags: { $size: 3 } })).toEqual([]);
  });

  it("empty or missing is $exists: false OR $size: 0 ($size: 0 alone skips a missing field)", () => {
    expect(ids({ $or: [{ tags: { $exists: false } }, { tags: { $size: 0 } }] })).toEqual([1, 4, 5]);
  });

  it("composes with the element operators and $not", () => {
    expect(ids({ tags: { $size: 2, $eq: "b" } })).toEqual([3]);
    expect(ids({ $not: { tags: { $size: 0 } } })).toEqual([2, 3, 4, 5, 6]);
  });
});

describe("null against array fields (as on a real mongod)", () => {
  // The documented Mongo results over these docs (ids 1..7):
  //   { labels: null } / $in:[null]   → 2 (null element), 4 (missing), 5 (null)
  //   $ne:null / $nin:[null]          → 1, 3, 6, 7
  const ids = idsOf([
    [1, { labels: ["bug", "ui"] }],
    [2, { labels: [null, "a"] }],
    [3, { labels: [] }],
    [4, {}],
    [5, { labels: null }],
    [6, { labels: [["x"]] }],
    [7, { labels: ["bug"] }],
  ]);

  it("{ labels: null } and $in: [null] match a null element, a null and a missing field", () => {
    expect(ids({ labels: null } as FilterExpr)).toEqual([2, 4, 5]);
    expect(ids({ labels: { $eq: null } })).toEqual([2, 4, 5]);
    expect(ids({ labels: { $in: [null] } })).toEqual([2, 4, 5]);
  });

  it("$ne: null and $nin: [null] are their exact negation", () => {
    expect(ids({ labels: { $ne: null } })).toEqual([1, 3, 6, 7]);
    expect(ids({ labels: { $nin: [null] } })).toEqual([1, 3, 6, 7]);
  });
});

describe("$regex", () => {
  it("honors flags — /foo/i matches FOO case-insensitively (why: flags parsed from RegExp)", () => {
    expect(match({ name: { $regex: /foo/i } }, { name: "FOO" })).toBe(true);
    expect(match({ name: { $regex: /foo/ } }, { name: "FOO" })).toBe(false);
  });

  it("honors anchoring — /^a/ matches only a prefix (why: pattern is a real RegExp)", () => {
    expect(match({ name: { $regex: /^a/ } }, { name: "apple" })).toBe(true);
    expect(match({ name: { $regex: /^a/ } }, { name: "banana" })).toBe(false);
  });

  it("accepts a /pattern/flags string form (why: parseRegexString string parsing)", () => {
    expect(match({ name: { $regex: "/foo/i" } } as FilterExpr, { name: "FOObar" })).toBe(true);
  });

  it("does not match a non-string or absent field (why: null-guard + stringify)", () => {
    expect(match({ name: { $regex: /foo/ } }, {})).toBe(false);
    expect(match({ name: { $regex: /foo/ } }, { name: null })).toBe(false);
  });
});

describe("$exists", () => {
  it("$exists:true requires a non-null value — present-null counts as absent (why: SQL IS NOT NULL parity)", () => {
    expect(match({ mid: { $exists: true } }, { mid: "x" })).toBe(true);
    expect(match({ mid: { $exists: true } }, { mid: 0 })).toBe(true);
    expect(match({ mid: { $exists: true } }, { mid: {} })).toBe(true);
    expect(match({ mid: { $exists: true } }, { mid: [] })).toBe(true);
    expect(match({ mid: { $exists: true } }, { mid: null })).toBe(false);
    expect(match({ mid: { $exists: true } }, {})).toBe(false);
  });

  it("$exists:false matches null or missing — the exact complement (why: SQL IS NULL parity)", () => {
    expect(match({ mid: { $exists: false } }, {})).toBe(true);
    expect(match({ mid: { $exists: false } }, { mid: null })).toBe(true);
    expect(match({ mid: { $exists: false } }, { mid: "x" })).toBe(false);
    expect(match({ mid: { $exists: false } }, { mid: {} })).toBe(false);
  });

  it("nested paths: a null / missing parent means the leaf does not exist", () => {
    expect(match({ "a.b": { $exists: true } }, { a: { b: 1 } })).toBe(true);
    expect(match({ "a.b": { $exists: true } }, { a: { b: null } })).toBe(false);
    expect(match({ "a.b": { $exists: false } }, { a: null })).toBe(true);
  });
});

describe("nested dot-path fields", () => {
  it("filters on nested numeric/string fields (why: dot paths traverse nested objects)", () => {
    const row = { profile: { age: 30, city: "NYC" } };
    expect(match({ "profile.age": { $gt: 18 } }, row)).toBe(true);
    expect(match({ "profile.city": "NYC" }, row)).toBe(true);
    expect(match({ "profile.city": "LA" }, row)).toBe(false);
  });

  it("does not match when an intermediate object is missing (why: getPath returns undefined)", () => {
    expect(match({ "profile.age": { $gt: 18 } }, {})).toBe(false);
    expect(match({ "profile.city": "NYC" }, { profile: 5 })).toBe(false);
  });
});

describe("$and / $or / $not composition", () => {
  it("$and requires all children (why: conjunction)", () => {
    const filter: FilterExpr = { $and: [{ age: { $gte: 18 } }, { role: "user" }] };
    expect(match(filter, { age: 20, role: "user" })).toBe(true);
    expect(match(filter, { age: 20, role: "admin" })).toBe(false);
    expect(match(filter, { age: 10, role: "user" })).toBe(false);
  });

  it("$or requires some child (why: disjunction)", () => {
    const filter: FilterExpr = { $or: [{ role: "admin" }, { age: { $gte: 65 } }] };
    expect(match(filter, { role: "admin", age: 30 })).toBe(true);
    expect(match(filter, { role: "user", age: 70 })).toBe(true);
    expect(match(filter, { role: "user", age: 30 })).toBe(false);
  });

  it("$not negates its child (why: logical negation)", () => {
    const filter: FilterExpr = { $not: { role: "admin" } };
    expect(match(filter, { role: "user" })).toBe(true);
    expect(match(filter, { role: "admin" })).toBe(false);
  });

  it("composes nested logical nodes (why: structural recursion via walkFilter)", () => {
    const filter: FilterExpr = {
      $and: [{ active: true }, { $or: [{ role: "admin" }, { $not: { banned: true } }] }],
    };
    expect(match(filter, { active: true, role: "admin", banned: true })).toBe(true);
    expect(match(filter, { active: true, role: "user", banned: false })).toBe(true);
    expect(match(filter, { active: true, role: "user", banned: true })).toBe(false);
    expect(match(filter, { active: false, role: "admin", banned: false })).toBe(false);
  });

  it("a multi-field comparison node is an implicit $and (why: walkFilter combines fields with and())", () => {
    const filter: FilterExpr = { role: "user", age: { $gte: 18 } };
    expect(match(filter, { role: "user", age: 20 })).toBe(true);
    expect(match(filter, { role: "user", age: 10 })).toBe(false);
  });
});

describe("unsupported operator", () => {
  it("throws DbError INVALID_QUERY for an unknown operator (why: cannot scan e.g. $geoWithin)", () => {
    const filter = {
      location: { $geoWithin: { center: [0, 0], radius: 1 } },
    } as unknown as FilterExpr;
    expect(() => buildMemoryPredicate(filter)).toThrow(DbError);
    try {
      buildMemoryPredicate(filter);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DbError);
      expect((err as DbError).code).toBe("INVALID_QUERY");
      expect((err as DbError).errors[0]?.path).toBe("location");
    }
  });
});

// ── Finding 34: mixed comparison + logical nodes (uniqu ≥ 0.1.8 implicit AND) ──
describe("mixed comparison + logical nodes — predicate isolation", () => {
  const mixed: FilterExpr = {
    id: 101,
    nextRefreshAt: { $lte: 5 },
    $or: [{ a: 1 }, { b: 2 }],
  } as any;

  it("matches only rows satisfying every sibling predicate AND the $or", () => {
    expect(match(mixed, { id: 101, nextRefreshAt: 3, a: 1 })).toBe(true);
    expect(match(mixed, { id: 102, nextRefreshAt: 3, a: 1 })).toBe(false); // id sibling
    expect(match(mixed, { id: 101, nextRefreshAt: 9, a: 1 })).toBe(false); // range sibling
    expect(match(mixed, { id: 101, nextRefreshAt: 3, a: 0, b: 0 })).toBe(false); // $or
    expect(match(mixed, { id: 101, nextRefreshAt: 3, a: 0, b: 2 })).toBe(true);
  });
});

describe("$integerRegex (regex over the decimal text of an integer field)", () => {
  const p = (pattern: string) => buildMemoryPredicate({ n: { $integerRegex: pattern } } as never);

  it("matches the canonical decimal text of integral numbers and bigints", () => {
    expect(p("2946")({ n: 29461277 })).toBe(true);
    expect(p("^-29")({ n: -2946 })).toBe(true);
    expect(p("^0$")({ n: 0 })).toBe(true);
    expect(p("^10{16}$")({ n: 10000000000000000 })).toBe(true);
    expect(p("^9007199254740993$")({ n: 9007199254740993n })).toBe(true);
  });

  it("never matches a missing, null, fractional or non-numeric value", () => {
    for (const row of [{}, { n: null }, { n: 1.5 }, { n: "2946" }, { n: true }]) {
      expect(p(".*")(row as never)).toBe(false);
    }
  });
});
