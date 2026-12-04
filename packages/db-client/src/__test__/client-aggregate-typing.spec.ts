/**
 * Compile-only (`vp lint` type-checks this; the blocks never reach `fetch()`):
 * `aggregate()` is generic over the controls (since 0.1.207), so the filter is
 * typed by the model — a misspelled filter field fails, relation predicates
 * pass — while the rows are still inferred from the literal `$select`. The
 * check and the row types are `@atscript/db`'s, shared with the server.
 */
import { describe, it, expectTypeOf } from "vite-plus/test";

import { Client } from "../client";
import type { AggregateControls, AggregateQuery, AggregateRows, ClientLike } from "../index";
import type { CaOrder } from "./fixtures/client-agg.as";

const never = (): boolean => Math.random() > 2;

type Own = (typeof CaOrder)["__ownProps"];

describe("Client.aggregate() — the filter", () => {
  it("rejects a misspelled filter field", () => {
    if (never()) {
      const orders = new Client<typeof CaOrder>("/api/orders");
      void orders.aggregate({
        filter: { status: "open" },
        controls: { $groupBy: ["status"], $select: ["status"] },
      });
      void orders.aggregate({
        // @ts-expect-error "statu" is not a field
        filter: { statu: "open" },
        controls: { $groupBy: ["status"], $select: ["status"] },
      });
    }
  });

  it("accepts a relation predicate (the server runs it), and checks the fields inside it", () => {
    if (never()) {
      const orders = new Client<typeof CaOrder>("/api/orders");
      void orders.aggregate({
        filter: { items: { $some: { quantity: { $gt: 5 } } } },
        controls: { $groupBy: ["status"], $select: ["status", { $fn: "count", $field: "*" }] },
      });
      void orders.aggregate({
        // @ts-expect-error "quantty" is not a field of the related item
        filter: { items: { $some: { quantty: 5 } } },
        controls: { $groupBy: ["status"] },
      });
    }
  });
});

describe("Client.aggregate() — the controls", () => {
  it("rejects a misspelled $groupBy entry, $field and $sort key", () => {
    if (never()) {
      const orders = new Client<typeof CaOrder>("/api/orders");
      // @ts-expect-error "statsu" is not a field
      void orders.aggregate({ controls: { $groupBy: ["statsu"], $select: ["status"] } });
      void orders.aggregate({
        // @ts-expect-error "totl" is not a field
        controls: { $groupBy: ["status"], $select: [{ $fn: "sum", $field: "totl", $as: "t" }] },
      });
      void orders.aggregate({
        controls: {
          $groupBy: ["status"],
          $select: ["status", { $fn: "count", $field: "*", $as: "orders" }],
          // @ts-expect-error "ordrs" is neither a $groupBy key nor a $select alias
          $sort: { ordrs: -1 },
        },
      });
    }
  });

  it("refuses sum / avg over a string field (since 0.1.213)", () => {
    if (never()) {
      const orders = new Client<typeof CaOrder>("/api/orders");
      void orders.aggregate({
        // @ts-expect-error "status" is a string: no sum
        controls: { $groupBy: ["cafeId"], $select: [{ $fn: "sum", $field: "status", $as: "s" }] },
      });
    }
  });

  it("closes the controls: a misspelled keyword fails alone or beside valid ones (since 0.1.213)", () => {
    if (never()) {
      const orders = new Client<typeof CaOrder>("/api/orders");
      // @ts-expect-error "$sortt" is no aggregate keyword
      void orders.aggregate({ controls: { $groupBy: ["status"], $sortt: { status: 1 } } });
      void orders.aggregate({
        // @ts-expect-error "$sortt" beside a valid keyword
        controls: { $groupBy: ["status"], $limit: 5, $sortt: { status: 1 } },
      });
      // a grouped text search: `$search` / `$index`
      void orders.aggregate({ controls: { $groupBy: ["status"], $search: "x", $index: "text" } });
      // an untyped client passes any $-keyword through
      void new Client("/api/x").aggregate({ controls: { $groupBy: ["a"], $custom: 1 } });
    }
  });

  it("sorts by a $groupBy key, a computed alias, a default alias and a bucket alias", () => {
    if (never()) {
      const orders = new Client<typeof CaOrder>("/api/orders");
      void orders.aggregate({
        controls: {
          $groupBy: ["status", "month"],
          $select: [
            "status",
            { $bucket: "month", $field: "placedAt", $as: "month" },
            { $fn: "count", $field: "*" },
            { $fn: "sum", $field: "kg", $as: "kg" },
          ],
          $sort: { status: 1, month: -1, count_star: -1, kg: 1 },
        },
      });
    }
  });
});

describe("Client.aggregate() — the rows", () => {
  it("infers flat rows: a dimension's type, counts, a decimal sum / avg as a decimal", () => {
    if (never()) {
      const orders = new Client<typeof CaOrder>("/api/orders");
      const rows = orders.aggregate({
        filter: { status: { $ne: "void" } },
        controls: {
          $groupBy: ["status"],
          $select: [
            "status",
            { $fn: "count", $field: "*", $as: "orders" },
            { $fn: "sum", $field: "total", $as: "revenue" },
            { $fn: "avg", $field: "total", $as: "avgTotal" },
            { $fn: "sum", $field: "kg", $as: "kg" },
          ],
        },
      });
      type Row = Awaited<typeof rows>[number];
      expectTypeOf<Row["status"]>().toEqualTypeOf<string>();
      expectTypeOf<Row["orders"]>().toEqualTypeOf<number>();
      expectTypeOf<Row["revenue"]>().toEqualTypeOf<decimal>();
      expectTypeOf<Row["avgTotal"]>().toEqualTypeOf<decimal>();
      expectTypeOf<Row["kg"]>().toEqualTypeOf<number>();
      // @ts-expect-error a misspelled alias is not a row field
      void (null as unknown as Row).ordrs;
      // @ts-expect-error a field neither grouped nor selected is not a row field
      void (null as unknown as Row).cafeId;
    }
  });

  it("checks a two-level query's outer names against its inner columns", () => {
    if (never()) {
      const orders = new Client<typeof CaOrder>("/api/orders");
      void orders.aggregate({
        controls: {
          $from: { $groupBy: ["cafeId"], $select: [{ $fn: "count", $field: "*", $as: "orders" }] },
          // @ts-expect-error "ordrs" is not an inner column
          $select: [{ $fn: "avg", $field: "ordrs", $as: "avgOrders" }],
        },
      });
    }
  });

  it("a query built at runtime is passed with a cast and answers plain rows", () => {
    if (never()) {
      const orders = new Client<typeof CaOrder>("/api/orders");
      const dynamic = {} as AggregateQuery;
      // @ts-expect-error an untyped query does not fit a typed client
      void orders.aggregate(dynamic);
      const rows = orders.aggregate(dynamic as never);
      expectTypeOf<Awaited<typeof rows>>().toEqualTypeOf<Record<string, unknown>[]>();
      // an untyped client takes it as is
      void new Client("/api/orders").aggregate({ controls: { $groupBy: ["anything"] } });
    }
  });

  it("exports the shared AggregateRows / AggregateControls, and ClientLike follows", () => {
    type C = { $groupBy: ["status"]; $select: ["status", { $fn: "count"; $field: "*" }] };
    expectTypeOf<C>().toMatchTypeOf<AggregateControls<Own>>();
    expectTypeOf<
      AggregateRows<Own, { controls: C }>[number]["count_star"]
    >().toEqualTypeOf<number>();
    if (never()) {
      const like = {} as ClientLike<typeof CaOrder>;
      void like.aggregate({
        // @ts-expect-error ClientLike checks the filter the same way
        filter: { statu: "open" },
        controls: { $groupBy: ["status"] },
      });
    }
  });
});
