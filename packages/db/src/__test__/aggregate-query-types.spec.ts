import { describe, it, expectTypeOf } from "vite-plus/test";

import type {
  AggregateQuery,
  AtscriptDbReadable,
  NestedAggregateQuery,
  NestedAggregateResult,
  StageRow,
} from "../index";
import type { AggregateStage, NestedAggregateControls, ValidNested } from "../agg";
import type { AtscriptDbTable } from "../table/db-table";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import type { AggOrders, AggPages } from "./fixtures/agg-orders.as";
import type { ExprIssue } from "./fixtures/agg-exprs.as";
import type { RfTicket } from "./fixtures/rel-filter.as";

// `aggregate()` is typed since 0.1.207, like the db-client's: the filter by the
// table's fields (relation predicates included), `$groupBy` / `$sort` / the
// `$select` fields by `AggregateCheck`, and the rows by `AggregateRows`. It
// accepts a two-level query (`controls.$from`) at the type level since 0.1.177.
// Calls sit behind `Math.random() > 2`: type-checked (by the type-aware lint),
// never run.

declare const orders: AtscriptDbTable<typeof AggOrders>;
declare const pages: AtscriptDbTable<typeof AggPages>;
declare const issues: AtscriptDbTable<typeof ExprIssue>;
declare const tickets: AtscriptDbTable<typeof RfTicket>;
declare const untyped: AtscriptDbTable;

type Rows = Array<Record<string, unknown>>;

/** Generic code widening a typed readable — the return type of `aggregate()` must not block it. */
function widen<T extends TAtscriptAnnotatedType>(readable: AtscriptDbReadable<T>) {
  const wide: AtscriptDbReadable<any> = readable;
  return wide;
}

/** A caller's own typed two-level signature — the one uniqu documents. */
declare function typed<const Q extends NestedAggregateQuery<AggOrders>>(
  query: Q & ValidNested<AggOrders, Q>,
): {
  rows: NestedAggregateResult<AggOrders, Q>[];
  inner: StageRow<AggOrders, Q["controls"]["$from"]>;
};

describe("aggregate() query typing", () => {
  it("types the rows of a flat query: $groupBy fields keep their type, aggregates are numbers", async () => {
    if (Math.random() > 2) {
      const rows = await orders.aggregate({
        filter: { status: "paid" },
        controls: {
          $groupBy: ["region"],
          $select: [
            "region",
            { $fn: "sum", $field: "amount", $as: "total" },
            { $fn: "count", $field: "*" },
          ],
          $sort: { total: -1, region: 1, count_star: -1 },
        },
      });
      expectTypeOf(rows[0]!.region).toEqualTypeOf<string>();
      expectTypeOf(rows[0]!.total).toEqualTypeOf<number>();
      expectTypeOf(rows[0]!.count_star).toEqualTypeOf<number>();
      // @ts-expect-error a misspelled alias is not a row field
      void rows[0]!.totl;
      // @ts-expect-error a field neither grouped nor selected is not a row field
      void rows[0]!.status;
    }
  });

  it("types an ungrouped flat query's sum `number | null` and its count `number`", async () => {
    if (Math.random() > 2) {
      // WHY: an ungrouped query (`$groupBy: []`) answers one row even over no input,
      // its sum null then (a count is 0) — the row must be typed as the runtime returns it.
      const rows = await orders.aggregate({
        filter: { status: "paid" },
        controls: {
          $groupBy: [],
          $select: [
            { $fn: "sum", $field: "amount", $as: "total" },
            { $fn: "count", $field: "*", $as: "n" },
          ],
        },
      });
      expectTypeOf(rows[0]!.total).toEqualTypeOf<number | null>();
      expectTypeOf(rows[0]!.n).toEqualTypeOf<number>();
    }
  });

  it("types a sum / avg of a decimal as a decimal (a string: the value every adapter answers)", async () => {
    if (Math.random() > 2) {
      const rows = await issues.aggregate({
        controls: {
          $groupBy: ["status"],
          $select: [
            "status",
            { $fn: "sum", $field: "cost", $as: "spent" },
            { $fn: "avg", $field: "cost", $as: "avgCost" },
            { $fn: "sum", $field: "price", $as: "revenue" },
            { $fn: "max", $field: "cost", $as: "top" },
          ],
        },
      });
      expectTypeOf(rows[0]!.spent).toEqualTypeOf<decimal>();
      expectTypeOf(rows[0]!.avgCost).toEqualTypeOf<decimal>();
      expectTypeOf(rows[0]!.top).toEqualTypeOf<decimal>();
      expectTypeOf(rows[0]!.revenue).toEqualTypeOf<number>();
    }
  });

  it("refuses sum / avg over a string field; count / min / max take it", () => {
    if (Math.random() > 2) {
      void issues.aggregate({
        // @ts-expect-error "title" is a string: no sum
        controls: { $groupBy: ["status"], $select: [{ $fn: "sum", $field: "title", $as: "t" }] },
      });
      void issues.aggregate({
        // @ts-expect-error "title" is a string: no avg
        controls: { $groupBy: ["status"], $select: [{ $fn: "avg", $field: "title", $as: "t" }] },
      });
      void issues.aggregate({
        controls: {
          $groupBy: ["status"],
          $select: [
            { $fn: "count", $field: "title", $as: "n" },
            { $fn: "min", $field: "title", $as: "first" },
            { $fn: "max", $field: "title", $as: "last" },
          ],
        },
      });
    }
  });

  it("closes the controls: a misspelled keyword fails alone or beside valid ones (since 0.1.213)", () => {
    if (Math.random() > 2) {
      // @ts-expect-error "$sortt" is no aggregate keyword
      void orders.aggregate({ controls: { $groupBy: ["region"], $sortt: { region: 1 } } });
      void orders.aggregate({
        // @ts-expect-error "$sortt" beside a valid keyword
        controls: { $groupBy: ["region"], $limit: 5, $sortt: { region: 1 } },
      });
      void orders.aggregate({
        controls: {
          $from: { $groupBy: ["region"] },
          // @ts-expect-error "$limitt" on a two-level query
          $limitt: 5,
        },
      });
      // a grouped text search: `$search` / `$index`
      void orders.aggregate({
        controls: { $groupBy: ["region"], $limit: 5, $search: "x", $index: "names" },
      });
      void orders.aggregate({
        controls: { $from: { $groupBy: ["region"] }, $search: "x" },
      });
      // an untyped table passes any $-keyword through
      void untyped.aggregate({ controls: { $groupBy: ["a"], $limit: 5, $custom: 1 } });
    }
  });

  it("nests a dotted $groupBy field in the row, like every adapter returns it; aliases stay flat", async () => {
    if (Math.random() > 2) {
      const rows = await pages.aggregate({
        controls: {
          $groupBy: ["stats.views", "title"],
          $select: ["stats.views", "title", { $fn: "sum", $field: "stats.views", $as: "v" }],
          $sort: { "stats.views": -1, v: 1 },
        },
      });
      expectTypeOf(rows[0]!).toEqualTypeOf<{
        title: string;
        v: number;
        stats: { views: number };
      }>();
      // @ts-expect-error the dotted path is no key of the row
      void rows[0]!["stats.views"];

      const outer = await pages.aggregate({
        controls: {
          $from: {
            $groupBy: ["stats.views", "title"],
            $select: [{ $fn: "count", $field: "*", $as: "n" }],
          },
          $groupBy: ["stats.views"],
          $select: ["stats.views", { $fn: "sum", $field: "n", $as: "total" }],
        },
      });
      expectTypeOf(outer[0]!).toEqualTypeOf<{ total: number; stats: { views: number } }>();
    }
  });

  it("rejects a misspelled filter field, $groupBy entry, $field and $sort key", () => {
    if (Math.random() > 2) {
      void orders.aggregate({
        // @ts-expect-error "statu" is not a field
        filter: { statu: "paid" },
        controls: { $groupBy: ["region"], $select: ["region"] },
      });
      // @ts-expect-error "regoin" is not a field
      void orders.aggregate({ controls: { $groupBy: ["regoin"] } });
      void orders.aggregate({
        // @ts-expect-error "amont" is not a field
        controls: { $groupBy: ["region"], $select: [{ $fn: "sum", $field: "amont" }] },
      });
      void orders.aggregate({
        controls: {
          $groupBy: ["region"],
          $select: ["region", { $fn: "count", $field: "*", $as: "n" }],
          // @ts-expect-error "nn" is neither a $groupBy key nor a $select alias
          $sort: { nn: -1 },
        },
      });
    }
  });

  it("accepts a relation predicate in the filter, and checks the fields inside it", () => {
    if (Math.random() > 2) {
      void tickets.aggregate({
        filter: { issues: { $some: { title: "crash" } } },
        controls: { $groupBy: ["status"], $select: ["status", { $fn: "count", $field: "*" }] },
      });
      void tickets.aggregate({
        // @ts-expect-error "titel" is not a field of the related issue
        filter: { issues: { $some: { titel: "crash" } } },
        controls: { $groupBy: ["status"] },
      });
    }
  });

  it("types the documented two-level query: inner columns, outer aliases", async () => {
    if (Math.random() > 2) {
      const spend = await orders.aggregate({
        filter: { status: "paid" },
        controls: {
          $from: {
            $groupBy: ["region", "name"],
            $select: [
              { $fn: "sum", $field: "amount", $as: "spent" },
              { $fn: "count", $field: "*", $as: "orders" },
            ],
          },
          $groupBy: ["region"],
          $select: [
            "region",
            { $fn: "count", $field: "*", $as: "customers" },
            { $fn: "avg", $field: "spent", $as: "avgSpent" },
            { $fn: "count", $field: "*", $where: { orders: { $gt: 1 } }, $as: "returning" },
          ],
          $sort: { avgSpent: -1 },
        },
      });
      expectTypeOf(spend[0]!.region).toEqualTypeOf<string>();
      expectTypeOf(spend[0]!.avgSpent).toEqualTypeOf<number>();
      expectTypeOf(spend[0]!.returning).toEqualTypeOf<number>();
      void orders.aggregate({
        controls: {
          $from: { $groupBy: ["region"] },
          // @ts-expect-error "status" is a table field, not an inner column
          $select: ["status"],
        },
      });
    }
  });

  it("accepts a two-level query without an outer $groupBy (one row over all inner rows)", async () => {
    if (Math.random() > 2) {
      const rows = await orders.aggregate({
        filter: {},
        controls: {
          $from: { $groupBy: ["region"], $select: [{ $fn: "sum", $field: "amount", $as: "t" }] },
          $select: [{ $fn: "avg", $field: "t", $as: "avgTotal" }],
        },
      });
      expectTypeOf(rows[0]!.avgTotal).toEqualTypeOf<number | null>();
    }
  });

  it("an untyped table accepts any field and answers plain rows", async () => {
    if (Math.random() > 2) {
      const rows = await untyped.aggregate({
        filter: { anything: 1 },
        controls: { $groupBy: ["anything"], $select: ["anything", { $fn: "sum", $field: "x" }] },
      });
      expectTypeOf(rows).toEqualTypeOf<Array<Record<string, any>>>();
    }
  });

  it("a query built at runtime is passed with a cast, and answers plain rows", async () => {
    if (Math.random() > 2) {
      const dynamic = {} as AggregateQuery | NestedAggregateQuery;
      // @ts-expect-error an untyped query does not fit a typed table's signature
      void orders.aggregate(dynamic);
      expectTypeOf(await orders.aggregate(dynamic as never)).toEqualTypeOf<Rows>();

      const stage = {
        $groupBy: ["region"],
        $select: [{ $fn: "sum", $field: "amount", $as: "t" }],
      } satisfies AggregateStage<AggOrders>;
      // A typed but non-literal `$groupBy` (`string[]`) cannot be checked either: same cast.
      const controls: NestedAggregateControls<AggOrders> = { $from: stage, $groupBy: [] };
      // @ts-expect-error the inner `$groupBy` is not a literal tuple
      void orders.aggregate({ controls });
      expectTypeOf(await orders.aggregate({ controls } as never)).toEqualTypeOf<Rows>();
    }
  });

  it("re-exports the helpers a caller types its own two-level signature with", () => {
    if (Math.random() > 2) {
      const { rows, inner } = typed({
        controls: {
          $from: { $groupBy: ["region"], $select: [{ $fn: "sum", $field: "amount", $as: "t" }] },
          $groupBy: ["region"],
          $select: ["region", { $fn: "avg", $field: "t", $as: "avgT" }],
        },
      });
      expectTypeOf(rows[0]!.region).toEqualTypeOf<string>();
      expectTypeOf(rows[0]!.avgT).toEqualTypeOf<number>();
      expectTypeOf(inner).toEqualTypeOf<{ t: number; region: string }>();
    }
  });

  it("still rejects what a two-level query cannot hold", () => {
    if (Math.random() > 2) {
      const inner = { $groupBy: ["region"] };
      // @ts-expect-error depth is fixed at two: no $from inside $from
      void orders.aggregate({ controls: { $from: { ...inner, $from: inner } } });
      // @ts-expect-error the inner level has no $sort (sort the outer result)
      void orders.aggregate({ controls: { $from: { ...inner, $sort: { region: 1 } } } });
      // @ts-expect-error the inner level has no $limit (page the outer result)
      void orders.aggregate({ controls: { $from: { ...inner, $limit: 5 } } });
      // @ts-expect-error a two-level query loads no relations
      void orders.aggregate({ controls: { $from: inner, $with: [{ name: "x" }] } });
    }
  });

  it("a typed readable stays assignable to AtscriptDbReadable<any>", () => {
    expectTypeOf<typeof orders>().toMatchTypeOf<AtscriptDbReadable<any>>();
    expectTypeOf(widen).toBeFunction();
  });
});
