import { describe, it, expect } from "vite-plus/test";
import { resolveBuckets } from "@uniqu/core";

import { DbError } from "../db-error";
import { SUPPORTED_AGGREGATE_FNS } from "../query/aggregate-fns";
import { hasComputedSelect, resolveComputedSelect, tableNamePredicate } from "../query/buckets";

// WHY: `resolveComputedSelect` answers controls without computed work (no
// non-string `$select` entry, no `$groupBy`, no `$rowOrder` — every plain
// read) without calling uniqu's resolver. Its answer must be the one uniqu
// gives for them, grouped or not; every other control still goes through it.

const fields = {
  flatMap: new Map<string, unknown>([
    ["name", {}],
    ["createdAt", {}],
  ]),
  physicalNames: new Set(["name", "created_at"]),
  navFields: new Set<string>(),
};

const resolved = (controls: Record<string, unknown> | undefined, aggregate?: boolean) => {
  try {
    return resolveComputedSelect(controls, fields, aggregate);
  } catch (error) {
    return (error as DbError).errors;
  }
};

describe("computed $select fast path", () => {
  const plain: Array<Record<string, unknown> | undefined> = [
    undefined,
    {},
    { $limit: 5, $sort: { name: 1 } },
    { $select: ["name", "createdAt"] },
    { $select: ["name", "name", "nope"] },
    { $select: [] },
    { $select: { name: 1 } },
    { $select: { name: 0 } },
    { $nulls: { name: "first" } },
    { $select: ["name"], $nulls: "bad" },
  ];

  it.each(plain)("%j resolves as uniqu does, grouped or not", (controls) => {
    expect(hasComputedSelect(controls)).toBe(false);
    for (const aggregate of [false, true, undefined]) {
      const uniqu = resolveBuckets(controls, {
        aggregate,
        fns: SUPPORTED_AGGREGATE_FNS,
        isField: tableNamePredicate(fields),
      });
      expect(uniqu.ok).toBe(true);
      if (!uniqu.ok) continue;
      expect(resolved(controls, aggregate)).toEqual({
        buckets: uniqu.buckets,
        exprs: uniqu.exprs,
        rowOrder: uniqu.rowOrder,
      });
    }
  });

  it("every other control still reaches uniqu's rules", () => {
    // a sparse `$select` — its hole at index 0 is no field name
    const holed: unknown[] = [];
    holed[1] = "name";
    const computed: Array<Record<string, unknown>> = [
      { $rowOrder: { name: 1 } },
      { $groupBy: [] },
      { $groupBy: ["name"] },
      { $select: ["name", { $fn: "count", $field: "*", $as: "_id" }] },
      { $select: [{ $bucket: "day", $field: "createdAt" }] },
      { $select: [5] },
      { $select: holed },
    ];
    for (const controls of computed) expect(hasComputedSelect(controls)).toBe(true);
    expect(resolved({ $rowOrder: { name: 1 } }, false)).toEqual([
      { path: "$rowOrder", message: "$rowOrder orders rows for first()/last() only" },
    ]);
    expect(
      resolved({ $select: ["name", { $fn: "count", $field: "*", $as: "_id" }] }, true),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: expect.stringContaining('"_id"') }),
      ]),
    );
    expect(resolved({ $select: [{ $bucket: "day", $field: "createdAt" }] }, false)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: "Calendar buckets are only valid in grouped queries" }),
      ]),
    );
    expect(resolved({ $select: [5] }, false)).toEqual([
      { path: "$select", message: "Unsupported $select entry at index 0" },
    ]);
    expect(resolved({ $select: holed }, false)).toEqual([
      { path: "$select", message: "Unsupported $select entry at index 0" },
    ]);
  });
});
