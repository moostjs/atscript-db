import { describe, expect, it } from "vite-plus/test";

import { arithAdd } from "@uniqu/core";

import { parseArith } from "../index";
import type { AtscriptDbTable } from "../table/db-table";
import type { AggOrders } from "./fixtures/agg-orders.as";
import type { GeoListing } from "./fixtures/geo-table.as";

// Calls sit behind `Math.random() > 2`: type-checked, never run.

declare const places: AtscriptDbTable<typeof GeoListing>;
declare const orders: AtscriptDbTable<typeof AggOrders>;

describe("typed queries of the documented forms", () => {
  it("a geo point field takes $geoWithin, in reads, mutations and inside $or", () => {
    if (Math.random() > 2) {
      const near = { $geoWithin: { center: [4.9, 52.4] as [number, number], radius: 500 } };
      void places.findMany({ filter: { geo: near } });
      void places.findMany({ filter: { geo: { $geoWithin: { center: [4.9, 52.4], radius: 1 } } } });
      void places.count({ filter: { $or: [{ altGeo: near }, { name: "a" }] } });
      void places.geoSearch([4.9, 52.4], { filter: { altGeo: near } });
      void places.updateMany({ geo: near }, { name: "x" });
      void places.deleteMany({ geo: near });
      void places.aggregate({
        filter: { geo: near },
        controls: { $groupBy: [], $select: [{ $fn: "count", $field: "*" }] },
      });
      // @ts-expect-error text is no geo point
      void places.findMany({ filter: { name: near } });
      // @ts-expect-error a circle has a radius
      void places.findMany({ filter: { geo: { $geoWithin: { center: [4.9, 52.4] } } } });
    }
  });

  it("parseArith() and arithAdd() are an $expr of a typed aggregate()", () => {
    expect(parseArith("a + b")).toEqual(arithAdd("a", "b"));
    if (Math.random() > 2) {
      void orders.aggregate({
        controls: {
          $groupBy: ["region"],
          $select: ["region", { $fn: "sum", $expr: parseArith("amount * 2"), $as: "twice" }],
        },
      });
    }
  });
});
