import { describe, it, expect, beforeAll } from "vite-plus/test";
import { DbError, compareExact } from "@atscript/db";

/**
 * The shared behaviour table of `long` and exact `decimal` columns on the
 * SQL adapters (since 0.1.209): the same data and expectations run against
 * SQLite (in memory) and the PostgreSQL / MySQL live suites. A long reads
 * back as its exact integer text on every read path (rows, by-id, `$with`,
 * views, aggregates, inserted ids); its comparands compare by value at
 * ±2^63 and 2^53 + 1, where a JS number would round them; `number` fields
 * and counts stay JS numbers.
 *
 * Fixture: `XkAccount`, `XkEntry`, `XkGroupTotals`, `XkEntryList` (see each
 * package's `fixtures/exact-kinds.as`). The caller syncs the schema on an
 * empty database; the cases seed it.
 */

export const MAX = "9223372036854775807"; // 2^63 - 1
export const MIN = "-9223372036854775808"; // -2^63
export const P53 = "9007199254740992"; // 2^53: what a double makes of 2^53 + 1
export const P53_1 = "9007199254740993"; // 2^53 + 1
export const P53_3 = "9007199254740995"; // 2^53 + 3

/** The accounts — explicit long ids (the generated ones are tested on `XkEntry`). */
// prettier-ignore
export const XK_ACCOUNTS = [
  { id: P53_1, big: MAX, code: P53_1, amount: "12345678901234567.89", price: "12.50", score: 1.5, hits: 3, active: true, grp: "max" },
  { id: P53_3, big: MIN, code: MIN, amount: "12345678901234567.88", price: "0.10", score: 2, hits: 4, active: false, grp: "min" },
  { id: "1001", big: P53_1, amount: "-0.01", price: "12.5", score: 2.5, hits: 5, active: true, grp: "a" },
  { id: "1002", big: P53_1, score: 3, hits: 6, active: false, grp: "a" },
  { id: "1003", big: "5", code: "5", score: 4, hits: 7, active: true, grp: "b" },
  { id: "1004", big: "-1", score: 0, hits: 8, active: false, grp: "b" },
];

/** What the cases need of a table / view (the readable API). */
type TReadable = {
  findMany(query?: never): Promise<Array<Record<string, any>>>;
  findOne(query?: never): Promise<Record<string, any> | null>;
  findById(id: never, query?: never): Promise<Record<string, any> | null>;
  findManyWithCount(query?: never): Promise<{ data: Array<Record<string, any>>; count: number }>;
  count(query?: never): Promise<number>;
  aggregate(query: never): Promise<Array<Record<string, any>>>;
};
type TTable = TReadable & {
  insertOne(row: never): Promise<{ insertedId: unknown }>;
  insertMany(rows: never): Promise<{ insertedIds: unknown[] }>;
};

export interface TExactKindTables {
  accounts: TTable;
  entries: TTable;
  totals: TReadable;
  entryList: TReadable;
}

export interface TExactKindOptions {
  /**
   * `decimal` is stored exactly (PostgreSQL NUMERIC, MySQL DECIMAL): read as
   * written at the column's scale. Without it (SQLite `REAL`) a decimal is
   * exact to 15 significant digits — the double's text.
   */
  exactDecimal: boolean;
  /**
   * A generated key follows the largest stored one (SQLite AUTOINCREMENT,
   * MySQL AUTO_INCREMENT): after an explicit `2^53 + 1` the next ones are
   * `2^53 + 2`, `+ 3`, … — exact only through bigints. PostgreSQL's identity
   * sequence starts at 1 regardless.
   */
  generatedFollowsMax: boolean;
}

/** Rejects with a `DbError` of `code`. */
async function expectDbError(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DbError);
  expect((error as DbError).code).toBe(code);
}

/** Whether `a` and `b` are the same number (decimal text of any scale, e.g. `"4.5000"` and `"4.5"`). */
const sameValue = (a: unknown, b: string) => compareExact(a, b) === 0;

const ids = (rows: Array<Record<string, any>>) => rows.map((r) => r.id);

export function defineExactKindCases(
  label: string,
  tables: () => TExactKindTables,
  opts: TExactKindOptions,
): void {
  const t = () => tables();
  const find = (filter: object, controls: object = { $sort: { id: 1 } }) =>
    t().accounts.findMany({ filter, controls } as never);

  describe(`[${label}] long / decimal — exact on every read path`, () => {
    beforeAll(async () => {
      await t().accounts.insertMany(XK_ACCOUNTS as never);
    });

    // Why: a long read through a JS number is rounded past 2^53 — every value is its text.
    it("round-trips ±2^63 and 2^53 + 1 as text; number fields stay numbers", async () => {
      const rows = await find({}, { $sort: { hits: 1 } });
      expect(rows.map((r) => [r.id, r.big, r.code ?? null])).toEqual([
        [P53_1, MAX, P53_1],
        [P53_3, MIN, MIN],
        ["1001", P53_1, null],
        ["1002", P53_1, null],
        ["1003", "5", "5"],
        ["1004", "-1", null],
      ]);
      for (const row of rows) {
        expect(typeof row.score).toBe("number");
        expect(typeof row.hits).toBe("number");
        expect(typeof row.createdAt).toBe("number");
        expect(typeof row.active).toBe("boolean");
      }
    });

    // Why: by-id and single-row reads take their own statements.
    it("findById / findOne read a long key exactly", async () => {
      const byId = await t().accounts.findById(P53_1 as never);
      expect(byId?.big).toBe(MAX);
      const one = await t().accounts.findOne({ filter: { big: MIN } } as never);
      expect(one?.id).toBe(P53_3);
      // 2^53: the double 2^53 + 1 turns into — no such row
      expect(await t().accounts.findById(P53 as never)).toBeNull();
    });

    // Why: a comparand through a double matches its neighbours (2^53 = 2^53 + 1).
    it("filters compare by value: =, <, >, $in, $nin with text and safe-number comparands", async () => {
      expect(ids(await find({ big: MAX }))).toEqual([P53_1]);
      expect(ids(await find({ big: P53 }))).toEqual([]);
      expect(ids(await find({ big: { $gt: P53 } }))).toEqual(["1001", "1002", P53_1]);
      expect(ids(await find({ big: { $lt: 0 } }))).toEqual(["1004", P53_3]);
      expect(ids(await find({ big: { $lte: "-9223372036854775807" } }))).toEqual([P53_3]);
      expect(ids(await find({ big: { $in: [P53_1, 5] } }))).toEqual(["1001", "1002", "1003"]);
      expect(ids(await find({ big: { $nin: [P53_1, 5, MIN] } }))).toEqual(["1004", P53_1]);
      expect(ids(await find({ big: 5 }))).toEqual(["1003"]);
      expect(ids(await find({ id: { $in: [P53_1, P53] } }))).toEqual([P53_1]);
    });

    // Why: text order is not value order ("-1" < "-9…", "5" > "1…").
    it("sorts by value", async () => {
      const rows = await find({}, { $sort: { big: 1, id: 1 } });
      expect(rows.map((r) => r.big)).toEqual([MIN, "-1", "5", P53_1, P53_1, MAX]);
      const desc = await find({}, { $sort: { id: -1 } });
      expect(ids(desc)).toEqual([P53_3, P53_1, "1004", "1003", "1002", "1001"]);
    });

    // Why: a unique long column is keyed by its exact value.
    it("a unique long column refuses the same value", async () => {
      await expectDbError(
        t().accounts.insertOne({ ...XK_ACCOUNTS[0], id: "2001", code: P53_1 } as never),
        "CONFLICT",
      );
    });

    // Why: counts are no long — they stay JS numbers next to long columns.
    it("count() and findManyWithCount() counts are numbers", async () => {
      expect(await t().accounts.count({ filter: { big: { $gt: 0 } } } as never)).toBe(4);
      const page = await t().accounts.findManyWithCount({
        filter: { grp: "a" },
        controls: { $limit: 1 },
      } as never);
      expect(page.count).toBe(2);
      expect(page.data[0]!.big).toBe(P53_1);
    });

    // Why: inserted ids come from RETURNING / insertId / the rowid — a long key reads as text.
    it("an increment long key returns text ids (explicit and generated)", async () => {
      const explicit = await t().entries.insertOne({
        id: P53_1,
        accountId: P53_1,
        qty: MAX,
      } as never);
      expect(explicit.insertedId).toBe(P53_1);
      const generated = await t().entries.insertMany([
        { accountId: P53_1, qty: MIN },
        { accountId: P53_3, qty: "7" },
        { accountId: "1001", qty: P53_1 },
      ] as never);
      for (const id of generated.insertedIds) expect(typeof id).toBe("string");
      if (opts.generatedFollowsMax) {
        expect(generated.insertedIds).toEqual([
          "9007199254740994",
          "9007199254740995",
          "9007199254740996",
        ]);
      }
      const stored = await t().entries.findMany({ controls: { $sort: { qty: 1 } } } as never);
      expect(stored.map((r) => [r.id, r.accountId, r.qty])).toEqual([
        [generated.insertedIds[0], P53_1, MIN],
        [generated.insertedIds[1], P53_3, "7"],
        [generated.insertedIds[2], "1001", P53_1],
        [P53_1, P53_1, MAX],
      ]);
    });

    // Why: a long foreign key joins its long target by value, in either direction.
    it("$with loads long → long relations both ways", async () => {
      const account = await t().accounts.findOne({
        filter: { id: P53_1 },
        controls: { $with: [{ name: "entries", controls: { $sort: { qty: 1 } } }] },
      } as never);
      expect(account?.entries.map((e: Record<string, any>) => e.qty)).toEqual([MIN, MAX]);
      const entries = await t().entries.findMany({
        filter: { qty: { $in: [MIN, "7"] } },
        controls: { $sort: { qty: 1 }, $with: [{ name: "account" }] },
      } as never);
      expect(entries.map((e) => [e.accountId, e.account?.id, e.account?.big])).toEqual([
        [P53_1, P53_1, MAX],
        [P53_3, P53_3, MIN],
      ]);
    });

    // Why: sum / min / max of a long are exact text, avg a decimal, count a number.
    it("aggregates: sum / min / max exact text, avg a decimal, counts numbers", async () => {
      const rows = await t().accounts.aggregate({
        controls: {
          $groupBy: ["grp"],
          $select: [
            "grp",
            { $fn: "sum", $field: "big", $as: "total" },
            { $fn: "avg", $field: "big", $as: "mean" },
            { $fn: "min", $field: "big", $as: "low" },
            { $fn: "max", $field: "big", $as: "high" },
            { $fn: "count", $field: "*", $as: "n" },
            { $fn: "sum", $field: "score", $as: "s" },
          ],
          $sort: { grp: 1 },
        },
      } as never);
      expect(rows.map((r) => [r.grp, r.total, r.low, r.high, r.n, r.s])).toEqual([
        ["a", "18014398509481986", P53_1, P53_1, 2, 5.5],
        ["b", "4", "-1", "5", 2, 4],
        ["max", MAX, MAX, MAX, 1, 1.5],
        ["min", MIN, MIN, MIN, 1, 2],
      ]);
      for (const row of rows) expect(typeof row.mean).toBe("string");
      expect(sameValue(rows.find((r) => r.grp === "b")!.mean, "2")).toBe(true);
      if (opts.exactDecimal) {
        // a double would read 9007199254740992
        expect(sameValue(rows.find((r) => r.grp === "a")!.mean, P53_1)).toBe(true);
      }
    });

    // Why: a $having comparand through a double matches its neighbours.
    it("$having compares exact aliases with exact comparands", async () => {
      const having = async ($having: object) =>
        (
          await t().accounts.aggregate({
            controls: {
              $groupBy: ["grp"],
              $select: [
                "grp",
                { $fn: "sum", $field: "big", $as: "total" },
                { $fn: "max", $field: "big", $as: "high" },
              ],
              $having,
              $sort: { grp: 1 },
            },
          } as never)
        ).map((r) => r.grp);
      expect(await having({ total: "18014398509481986" })).toEqual(["a"]);
      // the neighbour a double makes equal
      expect(await having({ total: "18014398509481985" })).toEqual([]);
      expect(await having({ high: { $gt: P53 } })).toEqual(["a", "max"]);
      expect(await having({ high: { $in: [MIN, 5] } })).toEqual(["b", "min"]);
    });

    // Why: a group key of a long column is a column read — its text.
    it("groups by a long column", async () => {
      const rows = await t().accounts.aggregate({
        controls: {
          $groupBy: ["big"],
          $select: ["big", { $fn: "count", $field: "*", $as: "n" }],
          $sort: { big: 1 },
        },
      } as never);
      expect(rows.map((r) => [r.big, r.n])).toEqual([
        [MIN, 1],
        ["-1", 1],
        ["5", 1],
        [P53_1, 2],
        [MAX, 1],
      ]);
    });

    // Why: a view is its own statement — its long columns (sums, joined columns) read exactly.
    it("views: an aggregation view's long sum / max and a join view's long columns", async () => {
      const totals = await t().totals.findMany({ controls: { $sort: { grp: 1 } } } as never);
      expect(totals.map((r) => [r.grp, r.total, r.top, r.n, r.scoreSum])).toEqual([
        ["a", "18014398509481986", P53_1, 2, 5.5],
        ["b", "4", "5", 2, 4],
        ["max", MAX, MAX, 1, 1.5],
        ["min", MIN, MIN, 1, 2],
      ]);
      expect(sameValue(totals[1]!.mean, "2")).toBe(true);
      const filtered = await t().totals.findMany({
        filter: { total: "18014398509481986" },
      } as never);
      expect(filtered.map((r) => r.grp)).toEqual(["a"]);
      const list = await t().entryList.findMany({ controls: { $sort: { qty: 1 } } } as never);
      expect(list.map((r) => [r.qty, r.big, r.score])).toEqual([
        [MIN, MAX, 1.5],
        ["7", MIN, 2],
        [P53_1, P53_1, 2.5],
        [MAX, MAX, 1.5],
      ]);
      expect(list.every((r) => typeof r.id === "string")).toBe(true);
    });

    // Why: a decimal read through a JS number is rounded past 15 significant digits.
    it(
      opts.exactDecimal
        ? "decimal: 20 significant digits round-trip and compare exactly; NUMERIC(10,2) reads its scale"
        : "decimal: REAL — exact to 15 significant digits (documented)",
      async () => {
        const rows = await find({ amount: { $exists: true } });
        const amounts = rows.map((r) => [r.id, r.amount, r.price ?? null]);
        if (opts.exactDecimal) {
          expect(amounts).toEqual([
            ["1001", "-0.01", "12.50"],
            [P53_1, "12345678901234567.89", "12.50"],
            [P53_3, "12345678901234567.88", "0.10"],
          ]);
          expect(ids(await find({ amount: { $gt: "12345678901234567.88" } }))).toEqual([P53_1]);
          expect(ids(await find({ amount: "12345678901234567.88" }))).toEqual([P53_3]);
          const [sum] = await t().accounts.aggregate({
            controls: { $select: [{ $fn: "sum", $field: "amount", $as: "total" }] },
          } as never);
          expect(sameValue(sum!.total, "24691357802469135.76")).toBe(true);
        } else {
          expect(amounts).toEqual([
            ["1001", "-0.01", "12.5"],
            [P53_1, "12345678901234568", "12.5"],
            [P53_3, "12345678901234568", "0.1"],
          ]);
        }
      },
    );
  });
}
