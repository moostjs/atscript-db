import type { DbSpace } from "@atscript/db";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { ownerProperty } from "./owner-property";

/**
 * Shared cases for tables with an owner (`@db.table.ownedBy`), built from
 * `fixtures/owned.as` of each adapter: what a table bound by `of()` answers
 * and changes, with the rows of two owners `a` and `b` that carry the same
 * numbers — and links between them that an app should never have written.
 */

type Row = Record<string, any>;

export interface TOwnerWorld {
  /** Where the tables of an owner are asked. */
  space: DbSpace;
  /** Where the tests look at the rows of everybody; default: `space`. */
  seen?: DbSpace;
  fx: Record<string, any>;
}

export interface TOwnerCaseOptions {
  /** The adapter has views with joins and aggregates. */
  views: boolean;
  /** The database finds `a` for `a `: it pads texts before it compares them. */
  padsTexts?: boolean;
}

/** The tables of the fixture, parents first. */
export const ownerTables = (fx: Record<string, any>) => [
  fx.OwTenant,
  fx.OwCustomer,
  fx.OwInvoice,
  fx.OwLine,
  fx.OwTag,
  fx.OwInvoiceTag,
  fx.OwBook,
  fx.OwNote,
  fx.OwPart,
  fx.OwUse,
];

/** The views every adapter can read, and those that need joins or groups. */
export const ownerViews = (fx: Record<string, any>, all: boolean) => [
  fx.OwAmounts,
  ...(all
    ? [
        fx.OwOpen,
        fx.OwLoose,
        fx.OwTied,
        fx.OwVouched,
        fx.OwOpenBig,
        fx.OwTotals,
        fx.OwTenantInvoices,
        fx.OwRows,
      ]
    : []),
];

/** The table of `type`, untyped — with every row (`ofAll()`) when it has owners. */
export function allRows({ space, seen = space, fx }: TOwnerWorld, name: string): any {
  const table = seen.get(fx[name]) as any;
  return fx[name].metadata.has("db.table.ownedBy") ? table.ofAll() : table;
}

/** Empties the tables and writes the rows of `a` and `b`. */
export async function seedOwners(world: TOwnerWorld): Promise<void> {
  const names = ownerTables(world.fx).map((type) =>
    Object.keys(world.fx).find((name) => world.fx[name] === type),
  ) as string[];
  for (const name of [...names].reverse()) await allRows(world, name).deleteMany({});
  const fill = (name: string, rows: Row[]) => allRows(world, name).insertMany(rows);
  await fill("OwTenant", [
    { id: "a", name: "A" },
    { id: "b", name: "B" },
  ]);
  await fill("OwCustomer", [
    { id: "ca1", tenantId: "a", code: "c1", name: "Ann" },
    { id: "ca2", tenantId: "a", code: "c2", name: "Abe" },
    { id: "cb1", tenantId: "b", code: "c1", name: "Bea" },
  ]);
  await fill("OwInvoice", [
    {
      id: "ia1",
      tenantId: "a",
      number: 1,
      customerId: "ca1",
      state: "open",
      amount: 10,
      marks: ["x"],
    },
    // names the customer of somebody else
    { id: "ia2", tenantId: "a", number: 2, customerId: "cb1", state: "paid", amount: 20 },
    {
      id: "ib1",
      tenantId: "b",
      number: 1,
      customerId: "cb1",
      state: "open",
      amount: 1000,
      marks: ["x"],
    },
    // … and here
    { id: "ib2", tenantId: "b", number: 2, customerId: "ca1", state: "paid", amount: 2000 },
  ]);
  await fill("OwLine", [
    { id: "la1", tenantId: "a", invoiceId: "ia1", amount: 4 },
    { id: "la2", tenantId: "a", invoiceId: "ia1", amount: 6 },
    { id: "lb1", tenantId: "b", invoiceId: "ib1", amount: 400 },
    // a line of b under an invoice of a, and the other way round
    { id: "lbx", tenantId: "b", invoiceId: "ia1", amount: 999 },
    { id: "lax", tenantId: "a", invoiceId: "ib1", amount: 5 },
  ]);
  await fill("OwTag", [
    { id: "ta", tenantId: "a", label: "tag of a" },
    { id: "tb", tenantId: "b", label: "tag of b" },
  ]);
  await fill("OwInvoiceTag", [
    { id: "x1", tenantId: "a", invoiceId: "ia1", tagId: "ta" },
    // a's own link to a tag of b; b's link of a's invoice to a's tag
    { id: "x2", tenantId: "a", invoiceId: "ia1", tagId: "tb" },
    { id: "x3", tenantId: "b", invoiceId: "ia2", tagId: "ta" },
  ]);
  await fill("OwBook", [
    { id: "k1", tenantId: "a", bookId: 1, title: "a one" },
    { id: "k2", tenantId: "a", bookId: 2, title: "a two" },
    { id: "k3", tenantId: "b", bookId: 1, title: "b one" },
  ]);
  await fill("OwNote", [
    { id: "n1", text: "on a", invoiceId: "ia1" },
    { id: "n2", text: "on b", invoiceId: "ib1" },
  ]);
}

// (SQL Server pads the text of a `@db.default.uuid` key to 36 characters)
const ids = (rows: Row[]) => rows.map((row): string => row.id.trimEnd()).toSorted();
const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "no error",
    (error: any) => error.code ?? String(error),
  );
/** What a write that must fail says: its code, and each entry without the values it names. */
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => "no error",
    (error: any) => [error.code, error.errors?.map((e: Row) => [e.path, e.code, e.message])],
  );

/**
 * All cases and the property, over the rows {@link seedOwners} writes before
 * each — in the space that synced, and in a new one for every question, which
 * has used no other table yet, as in a process that was just started.
 */
export function ownerSuite(
  getWorld: () => TOwnerWorld,
  options: TOwnerCaseOptions & { rounds: number; reopen?: () => DbSpace },
): void {
  const { rounds, reopen } = options;
  beforeEach(() => seedOwners(getWorld()));

  describe("in the space that synced", () => {
    ownerCases(getWorld, options);
    ownerProperty(getWorld, rounds);
  });

  describe.skipIf(!reopen)("in a space that has used no table yet", () => {
    const fresh = () => {
      const { space, fx } = getWorld();
      return { space: reopen!(), seen: space, fx };
    };
    ownerCases(fresh, options);
    ownerProperty(fresh, rounds);
  });
}

export function ownerCases(getWorld: () => TOwnerWorld, options: TOwnerCaseOptions): void {
  const of = (name: string, owner: unknown = "a") =>
    (getWorld().space.get(getWorld().fx[name]) as any).of(owner);
  const all = (name: string) => allRows(getWorld(), name);
  /** Every row that is not `a`'s, to compare before and after. */
  const foreign = async () => {
    const out: Record<string, Row[]> = {};
    for (const name of ["OwCustomer", "OwInvoice", "OwLine", "OwTag", "OwInvoiceTag", "OwBook"]) {
      out[name] = await all(name).findMany({
        filter: { tenantId: { $ne: "a" } },
        controls: { $sort: { id: 1 } },
      });
    }
    return out;
  };
  /** `write` must leave the rows of everybody else as they are. */
  const onlyMine = async <R>(write: () => Promise<R>): Promise<R> => {
    const before = await foreign();
    const result = await write();
    expect(await foreign()).toEqual(before);
    return result;
  };

  describe("reads", () => {
    it("finds, counts and pages the owner's rows only", async () => {
      const mine = of("OwInvoice");
      expect(ids(await mine.findMany({ filter: {}, controls: {} }))).toEqual(["ia1", "ia2"]);
      expect(await mine.count({ filter: {} })).toBe(2);
      expect(await mine.count({ filter: { state: "open" } })).toBe(1);
      const page = await mine.findManyWithCount({
        filter: {},
        controls: { $limit: 1, $sort: { number: 1 } },
      });
      expect([ids(page.data), page.count]).toEqual([["ia1"], 2]);
      expect(
        (await mine.findOne({ filter: { state: "open" }, controls: { $sort: { amount: -1 } } })).id,
      ).toBe("ia1");
    });

    it("answers for a row of somebody else as for a missing one", async () => {
      const mine = of("OwInvoice");
      expect(await mine.findById("ia1")).toMatchObject({ id: "ia1" });
      expect(await mine.findById("ib1")).toBeNull();
      expect(await mine.findById({ tenantId: "b", number: 1 })).toBeNull();
      expect(await mine.findById({ tenantId: "a", number: 1 })).toMatchObject({ id: "ia1" });
      expect(await mine.findOne({ filter: { id: "ib1" }, controls: {} })).toBeNull();
    });

    it("is not talked out of it by a filter", async () => {
      const mine = of("OwInvoice");
      for (const filter of [
        { $or: [{ tenantId: "b" }, { id: { $exists: true } }] },
        { $or: [{ tenantId: "b" }, { tenantId: { $ne: "x" } }] },
        { $not: { tenantId: "a", number: 99 } },
        { tenantId: { $in: ["a", "b"] } },
      ]) {
        expect(ids(await mine.findMany({ filter, controls: {} }))).toEqual(["ia1", "ia2"]);
      }
      expect(await mine.findMany({ filter: { tenantId: "b" }, controls: {} })).toEqual([]);
      expect(await mine.count({ filter: { $not: { tenantId: "a" } } })).toBe(0);
    });

    it("aggregates the owner's rows only", async () => {
      const mine = of("OwInvoice");
      const total = { $fn: "sum", $field: "amount", $as: "total" };
      expect(await mine.aggregate({ filter: {}, controls: { $select: [total] } })).toEqual([
        { total: 30 },
      ]);
      const groups = await mine.aggregate({
        filter: {},
        controls: { $groupBy: ["tenantId"], $select: ["tenantId", total] },
      });
      expect(groups).toEqual([{ tenantId: "a", total: 30 }]);
      const having = await mine.aggregate({
        filter: {},
        controls: {
          $groupBy: ["state"],
          $select: ["state", total],
          $having: { total: { $gt: 100 } },
        },
      });
      expect(having).toEqual([]);
      // totals of totals: the largest total of a state
      const nested = await mine.aggregate({
        filter: {},
        controls: {
          $from: { $groupBy: ["state"], $select: ["state", total] },
          $select: [{ $fn: "max", $field: "total", $as: "top" }],
        },
      });
      expect(nested).toEqual([{ top: 20 }]);
    });

    it("loads relations of the owner only", async () => {
      const mine = of("OwInvoice");
      const rows = await mine.findMany({
        filter: {},
        controls: {
          $sort: { id: 1 },
          $with: [
            { name: "customer", controls: { $with: [{ name: "invoices" }] } },
            { name: "lines" },
            { name: "tags" },
          ],
        },
      });
      expect(ids(rows)).toEqual(["ia1", "ia2"]);
      const [ia1, ia2] = rows;
      expect(ia1.customer.id).toBe("ca1");
      // ib2 of b names ca1 too
      expect(ids(ia1.customer.invoices)).toEqual(["ia1"]);
      expect(ids(ia1.lines)).toEqual(["la1", "la2"]);
      expect(ids(ia1.tags)).toEqual(["ta"]);
      // cb1 belongs to b, and so does the link of ia2 to ta
      expect(ia2.customer ?? null).toBeNull();
      expect([ia2.lines, ia2.tags]).toEqual([[], []]);
      const loaded: Row[] = [{ id: "ia1" }];
      await mine.loadRelations(loaded, [{ name: "lines" }]);
      expect(ids(loaded[0]!.lines)).toEqual(["la1", "la2"]);
    });

    it("tests relations against the owner's rows only", async () => {
      const mine = of("OwInvoice");
      const some = async (filter: Row) => ids(await mine.findMany({ filter, controls: {} }));
      expect(await some({ lines: { $some: { amount: 999 } } })).toEqual([]);
      expect(await some({ lines: { $some: { amount: { $gt: 5 } } } })).toEqual(["ia1"]);
      expect(await some({ lines: { $none: { amount: 999 } } })).toEqual(["ia1", "ia2"]);
      expect(await some({ customer: { $some: { name: "Bea" } } })).toEqual([]);
      expect(await some({ tags: { $some: { label: "tag of b" } } })).toEqual([]);
      expect(await some({ tags: { $some: { label: "tag of a" } } })).toEqual(["ia1"]);
      expect(
        await mine.count({
          filter: { customer: { $some: { invoices: { $some: { amount: 2000 } } } } },
        }),
      ).toBe(0);
    });

    it("refuses a related table without the owner's fields", async () => {
      const book = of("OwBook", { tenantId: "a", bookId: 1 });
      const [row] = await book.findMany({ filter: {}, controls: {} });
      expect(row.id).toBe("k1");
      expect(
        await code(book.findMany({ filter: {}, controls: { $with: [{ name: "invoice" }] } })),
      ).toBe("OWNER_MISSING");
      const note = getWorld().space.getTable(getWorld().fx.OwNote) as any;
      expect(ids(await note.findMany({ filter: {}, controls: {} }))).toEqual(["n1", "n2"]);
      expect(
        await code(note.findMany({ filter: {}, controls: { $with: [{ name: "invoice" }] } })),
      ).toBe("OWNER_MISSING");
      expect(
        await code(
          note.findMany({ filter: { invoice: { $some: { state: "open" } } }, controls: {} }),
        ),
      ).toBe("OWNER_MISSING");
      const tenants = getWorld().space.getTable(getWorld().fx.OwTenant) as any;
      expect(
        await code(tenants.findMany({ filter: {}, controls: { $with: [{ name: "invoices" }] } })),
      ).toBe("OWNER_MISSING");
    });
  });

  it("leads to any table with the same rows: of its owner, or of all", async () => {
    const { fx } = getWorld();
    const invoices = (from: any) =>
      from._tableOf(fx.OwInvoice).findMany({ filter: {}, controls: { $sort: { id: 1 } } });
    for (const name of ["OwTag", "OwInvoice"]) {
      expect(ids(await invoices(of(name)))).toEqual(["ia1", "ia2"]);
      expect((await invoices(all(name))).length).toBe(4);
      expect(await of(name)._tableOf(fx.OwTenant).count({ filter: {} })).toBe(2);
    }
  });

  describe("a space of one owner", () => {
    it("binds every table, and the relations of one without an owner", async () => {
      const { space, fx } = getWorld();
      const mine = space.of({ tenantId: "a" });
      expect(
        ids(await (mine.getTable(fx.OwInvoice) as any).findMany({ filter: {}, controls: {} })),
      ).toEqual(["ia1", "ia2"]);
      const notes = mine.getTable(fx.OwNote) as any;
      const rows = await notes.findMany({
        filter: {},
        controls: { $sort: { id: 1 }, $with: [{ name: "invoice" }] },
      });
      expect(rows.map((row: Row) => row.invoice?.id)).toEqual(["ia1", undefined]);
      expect(
        ids(
          await notes.findMany({ filter: { invoice: { $some: { state: "open" } } }, controls: {} }),
        ),
      ).toEqual(["n1"]);
      expect(await code((async () => mine.getTable(fx.OwBook))())).toBe("OWNER_INVALID");
      // a link to somebody else's row is a link to a missing one
      expect(await code(notes.insertOne({ id: "n3", text: "t", invoiceId: "ib1" }))).toBe(
        "FK_VIOLATION",
      );
    });
  });

  describe("an owner with blanks around it", () => {
    it("is refused, because a database may find another owner for it", async () => {
      const every = all("OwInvoice");
      const found = await every.count({ filter: { tenantId: "a " } });
      expect(found).toBe(options.padsTexts ? 2 : 0);
      for (const owner of ["a ", " a"]) {
        expect(() => of("OwInvoice", owner)).toThrow(
          expect.objectContaining({ code: "OWNER_INVALID" }),
        );
      }
    });

    it("is refused in a row that is written through ofAll", async () => {
      const every = all("OwInvoice");
      const row = { id: "ia9", tenantId: "a ", number: 9, state: "open", amount: 1 };
      expect(await code(every.insertOne(row))).toBe("OWNER_MISMATCH");
      expect(await code(every.updateOne({ id: "ia1", tenantId: "a ", state: "x" }))).toBe(
        "OWNER_MISMATCH",
      );
      expect(await code(every.replaceOne({ ...row, id: "ia1" }))).toBe("OWNER_MISMATCH");
      expect(await every.findById("ia1")).toMatchObject({ tenantId: "a", state: "open" });
    });
  });

  describe("owners that differ in case or accents only", () => {
    it("are different owners", async () => {
      const { space, fx } = getWorld();
      await space.getTable(fx.OwTenant).insertMany([
        { id: "A", name: "capital" },
        { id: "\u00E1", name: "accent" },
      ]);
      await of("OwCustomer", "A").insertOne({ id: "x1", code: "c1", name: "x", alias: "ANN" });
      await of("OwCustomer", "\u00E1").insertOne({ id: "x2", code: "c1", name: "x", alias: "ann" });
      // (tables whose owner is no foreign key compare it too)
      await of("OwTag", "A").insertOne({ id: "x3", label: "x" });
      const found = (name: string, owner: string, filter = {}) =>
        of(name, owner)
          .findMany({ filter, controls: { $sort: { id: 1 } } })
          .then(ids);

      expect(await found("OwCustomer", "a")).toEqual(["ca1", "ca2"]);
      expect(await found("OwCustomer", "A")).toEqual(["x1"]);
      expect(await found("OwCustomer", "\u00E1")).toEqual(["x2"]);
      expect(await found("OwTag", "A")).toEqual(["x3"]);
      expect(await found("OwTag", "a")).not.toContain("x3");
      await of("OwCustomer").updateOne({ id: "ca1", alias: "Ann" });
      // … also beside a condition on a field that ignores case
      expect(await found("OwCustomer", "a", { alias: "Ann" })).toEqual(["ca1"]);
      expect(await of("OwCustomer").count({ filter: { alias: "Ann" } })).toBe(1);
      expect(
        (await of("OwCustomer", "A").updateMany({ alias: "ANN" }, { alias: "x" })).matchedCount,
      ).toBe(1);
      expect((await of("OwCustomer", "A").deleteMany({})).deletedCount).toBe(1);
      expect(await all("OwCustomer").count({ filter: {} })).toBe(4);
      expect(await of("OwCustomer").findById("ca1")).toMatchObject({ alias: "Ann" });
    });
  });

  it("matches the exact text of an owner only", async () => {
    const long = "L".repeat(255);
    const stored = ["acme", "acme-\u00E9", "acme\uFFFD", "Stra\u00DFe", "10", long];
    await all("OwTag").insertMany(
      stored.map((tenantId, i) => ({ id: `e${i}`, tenantId, label: "x" })),
    );
    for (const owner of stored) expect(await of("OwTag", owner).count({ filter: {} })).toBe(1);
    const others = {
      case: "ACME",
      "no accent": "acme-e",
      "decomposed accent": "acme-e\u0301",
      "two letters for one": "Strasse",
      "full width": "\uFF41\uFF43\uFF4D\uFF45",
      "zero width": "ac\u200Bme",
      "soft hyphen": "ac\u00ADme",
      "a byte order mark inside": "ac\uFEFFme",
      control: "acme\u0001",
      nul: "acme\u0000",
      "nul and more": "acme\u0000x",
      unassigned: "acme\u{10FFFE}",
      "half a character": "acme\uD800",
      wildcards: "acm_",
      number: "10.0",
      exponent: "1e1",
      longer: `${long}X`,
    };
    for (const [what, owner] of Object.entries(others)) {
      // (a server may refuse the text itself)
      const found = await (async () => of("OwTag", owner).count({ filter: {} }))().catch(() => 0);
      expect(found, what).toBe(0);
    }
  });

  describe("ofAll", () => {
    it("reads and writes the rows of every owner, and leads to them", async () => {
      const every = all("OwInvoice");
      expect(await every.count({ filter: {} })).toBe(4);
      const rows = await every.findMany({
        filter: { id: "ia1" },
        controls: { $with: [{ name: "lines" }, { name: "tags" }] },
      });
      expect([ids(rows[0].lines), ids(rows[0].tags)]).toEqual([
        ["la1", "la2", "lbx"],
        ["ta", "tb"],
      ]);
      expect(
        ids(await every.findMany({ filter: { lines: { $some: { amount: 999 } } }, controls: {} })),
      ).toEqual(["ia1"]);
      expect((await every.updateMany({ state: "open" }, { amount: 7 })).matchedCount).toBe(2);
      // no row moves to another owner
      const invoice = { id: "ib1", number: 1, state: "s", amount: 3 };
      expect((await every.updateOne({ id: "ib1", tenantId: "a", amount: 3 })).matchedCount).toBe(0);
      expect((await every.replaceOne({ ...invoice, tenantId: "a" })).matchedCount).toBe(0);
      expect(await code(every.updateMany({ id: "ib1" }, { tenantId: "a" }))).toBe("OWNER_MISMATCH");
      expect((await every.updateOne({ id: "ib1", tenantId: "b", amount: 3 })).matchedCount).toBe(1);
      expect((await every.replaceOne({ ...invoice, tenantId: "b" })).matchedCount).toBe(1);
      expect(await every.findById("ib1")).toMatchObject({ tenantId: "b", state: "s" });
      expect((await all("OwTag").replaceMany({}, { tenantId: "b", label: "x" })).matchedCount).toBe(
        1,
      );
      // an insert needs the owner: nobody fills it in
      expect(
        await code(every.insertOne({ id: "z", number: 9, state: "open", amount: 1 })),
      ).not.toBe("no error");
    });
  });

  describe("inserts", () => {
    it("fills the owner in, into nested rows too", async () => {
      await onlyMine(async () => {
        await of("OwInvoice").insertOne({
          id: "ia3",
          number: 3,
          state: "open",
          amount: 1,
          customer: { id: "ca3", code: "c3", name: "Al" },
          lines: [
            { id: "la3", amount: 1 },
            { id: "la4", amount: 2 },
          ],
          tags: [{ label: "new" }, { id: "ta" }],
        });
      });
      expect(await all("OwInvoice").findById("ia3")).toMatchObject({
        tenantId: "a",
        customerId: "ca3",
      });
      expect((await all("OwCustomer").findById("ca3")).tenantId).toBe("a");
      expect(
        (await all("OwLine").findMany({ filter: { invoiceId: "ia3" }, controls: {} })).map(
          (r: Row) => r.tenantId,
        ),
      ).toEqual(["a", "a"]);
      expect(
        (await all("OwTag").findOne({ filter: { label: "new" }, controls: {} })).tenantId,
      ).toBe("a");
      expect(
        (await all("OwInvoiceTag").findMany({ filter: { invoiceId: "ia3" }, controls: {} })).map(
          (r: Row) => r.tenantId,
        ),
      ).toEqual(["a", "a"]);
      const linked = (id: string) =>
        refusal(
          of("OwInvoice").insertOne({
            id: "ia4",
            number: 4,
            state: "s",
            amount: 1,
            tags: [{ id }],
          }),
        );
      expect(await linked("tb")).toEqual(await linked("nope"));
      expect((await linked("tb"))[0]).toBe("FK_VIOLATION");
    });

    it("refuses a row that names another owner, wherever it stands", async () => {
      const mine = of("OwInvoice");
      const row = { id: "ia3", number: 3, state: "open", amount: 1 };
      await mine.insertOne({ ...row, tenantId: "a" });
      await onlyMine(async () => {
        expect(await code(mine.insertOne({ ...row, id: "q", number: 4, tenantId: "b" }))).toBe(
          "OWNER_MISMATCH",
        );
        expect(
          await code(
            mine.insertMany([
              { ...row, id: "q", number: 4 },
              { ...row, id: "r", number: 5, tenantId: "b" },
            ]),
          ),
        ).toBe("OWNER_MISMATCH");
        expect(
          await code(
            mine.insertOne({
              ...row,
              id: "q",
              number: 4,
              lines: [{ id: "l", amount: 1, tenantId: "b" }],
            }),
          ),
        ).toBe("OWNER_MISMATCH");
        expect(
          await code(
            mine.insertOne({
              ...row,
              id: "q",
              number: 4,
              customer: { id: "c", code: "c", name: "n", tenantId: "b" },
            }),
          ),
        ).toBe("OWNER_MISMATCH");
      });
      expect(await mine.count({ filter: {} })).toBe(3);
    });

    it("treats a link to a row of somebody else as a link to a missing one", async () => {
      const mine = of("OwInvoice");
      const row = { number: 3, state: "open", amount: 1 };
      const theirs = await refusal(mine.insertOne({ ...row, id: "q", customerId: "cb1" }));
      const missing = await refusal(mine.insertOne({ ...row, id: "q", customerId: "zz9" }));
      expect(theirs[0]).toBe("FK_VIOLATION");
      expect(theirs).toEqual(missing);
      expect(await code(mine.updateOne({ id: "ia1", customerId: "cb1" }))).toBe("FK_VIOLATION");
      expect(await code(mine.updateMany({ state: "open" }, { customerId: "cb1" }))).toBe(
        "FK_VIOLATION",
      );
      expect(await code(of("OwLine").insertOne({ id: "l", amount: 1, invoiceId: "ib1" }))).toBe(
        "FK_VIOLATION",
      );
      const found = await mine.validateRows([{ ...row, id: "q", customerId: "cb1" }], "insert", {
        fk: true,
      });
      expect(found.map((e: Row) => [e.path, e.code])).toEqual([["customerId", "FK_MISSING"]]);
      expect(await mine.insertOne({ ...row, id: "q", customerId: "ca2" })).toMatchObject({
        insertedId: "q",
      });
      // an owner of two fields shares one with the invoices
      const book = of("OwBook", { tenantId: "a", bookId: 1 });
      expect(await code(book.insertOne({ id: "k", title: "t", invoiceId: "ib1" }))).toBe(
        "FK_VIOLATION",
      );
      expect(await code(book.insertOne({ id: "k", title: "t", invoiceId: "ia1" }))).toBe(
        "no error",
      );
    });

    it("keeps numbers per owner: only the row's own key is shared", async () => {
      const mine = of("OwCustomer");
      // c9 is free for a, whoever else has it
      await of("OwCustomer", "b").insertOne({ id: "cb9", code: "c9", name: "B" });
      await onlyMine(async () => {
        await mine.insertOne({ id: "ca9", code: "c9", name: "A" });
        // the documented exception: the primary key of the database
        expect(await code(mine.insertOne({ id: "cb1", code: "c10", name: "A" }))).toBe("CONFLICT");
      });
    });

    it("skips a conflicting row, and never changes the one it met", async () => {
      await onlyMine(async () => {
        const result = await of("OwCustomer").insertMany(
          [
            { id: "cb1", code: "c7", name: "A" },
            { id: "ca8", code: "c8", name: "A" },
          ],
          { onConflict: "ignore" },
        );
        expect(result.insertedCount).toBe(1);
      });
      expect((await all("OwCustomer").findById("ca8")).tenantId).toBe("a");
    });
  });

  describe("a nested parent over the owner's own foreign key", () => {
    const tenants = async () =>
      (await all("OwTenant").findMany({ filter: {}, controls: { $sort: { id: 1 } } })).map(
        (t: Row) => [t.id, t.name],
      );
    const row = { id: "ca1", code: "c1", name: "Ann" };

    it.each([
      ["another owner", { id: "b", name: "taken over" }],
      ["a new owner", { id: "z", name: "new" }],
      ["no owner", { name: "new" }],
    ])("is refused for %s, before anything is written", async (_what, tenant) => {
      const mine = of("OwCustomer");
      const before = await tenants();
      const writes: Array<() => Promise<unknown>> = [
        () => mine.insertOne({ id: "ca9", code: "c9", name: "x", tenant }),
        () => mine.insertMany([{ id: "ca9", code: "c9", name: "x", tenant }]),
        () => mine.replaceOne({ ...row, tenant }),
        () => mine.bulkReplace([{ ...row, tenant }]),
      ];
      if ("id" in tenant) writes.push(() => mine.updateOne({ id: "ca1", tenant }));
      for (const write of writes) {
        expect(await code(write())).toBe("OWNER_MISMATCH");
        expect(await tenants()).toEqual(before);
      }
      expect(await all("OwCustomer").count({ filter: { id: "ca9" } })).toBe(0);
    });

    it("gets the owner filled in when its own table belongs to one", async () => {
      const uses = of("OwUse");
      await onlyMine(async () => {
        await uses.insertOne({ id: "u1", part: { no: 7, label: "left out" } });
        await uses.insertMany([
          { id: "u2", part: { no: 8, label: "left out" } },
          { id: "u3", part: { tenantId: "a", no: 9, label: "named" } },
        ]);
      });
      expect(
        (await all("OwPart").findMany({ filter: {}, controls: { $sort: { no: 1 } } })).map(
          (p: Row) => [p.tenantId, p.no],
        ),
      ).toEqual([
        ["a", 7],
        ["a", 8],
        ["a", 9],
      ]);
      expect(await all("OwUse").findById("u1")).toMatchObject({ tenantId: "a", partNo: 7 });
      await uses.replaceOne({ id: "u1", part: { no: 7, label: "again" } });
      expect((await of("OwPart").findOne({ filter: { no: 7 }, controls: {} })).label).toBe("again");
      expect(
        await code(uses.insertOne({ id: "u4", part: { tenantId: "b", no: 1, label: "x" } })),
      ).toBe("OWNER_MISMATCH");
      expect(await all("OwPart").count({ filter: {} })).toBe(3);
    });

    it("writes the owner's own row", async () => {
      await of("OwCustomer").replaceOne({ ...row, tenant: { id: "a", name: "A1" } });
      expect(await tenants()).toEqual([
        ["a", "A1"],
        ["b", "B"],
      ]);
      await of("OwCustomer").updateOne({ id: "ca1", tenant: { name: "A2" } });
      expect(await tenants()).toEqual([
        ["a", "A2"],
        ["b", "B"],
      ]);
    });
  });

  describe("changes", () => {
    it("updates and replaces the owner's rows only, and never the owner", async () => {
      const mine = of("OwInvoice");
      await onlyMine(async () => {
        expect((await mine.updateOne({ id: "ia1", amount: 11 })).matchedCount).toBe(1);
        expect((await mine.updateOne({ id: "ia1", tenantId: "a", amount: 12 })).matchedCount).toBe(
          1,
        );
        expect((await mine.updateOne({ id: "ib1", amount: 11 })).matchedCount).toBe(0);
        expect((await mine.updateOne({ id: "nope", amount: 11 })).matchedCount).toBe(0);
        expect(
          (
            await mine.bulkUpdate([
              { id: "ia1", amount: 13 },
              { id: "ib1", amount: 13 },
              { id: "ib2", amount: { $inc: 1 } },
            ])
          ).matchedCount,
        ).toBe(1);
        expect((await mine.updateMany({}, { amount: 14 })).matchedCount).toBe(2);
        expect((await mine.updateMany({ tenantId: "b" }, { amount: 14 })).matchedCount).toBe(0);
        expect((await mine.updateMany({ id: "ib1" }, { amount: { $inc: 1 } })).matchedCount).toBe(
          0,
        );
        const row = { number: 1, state: "new", amount: 5 };
        expect((await mine.replaceOne({ ...row, id: "ia1" })).matchedCount).toBe(1);
        expect((await mine.replaceOne({ ...row, id: "ib1" })).matchedCount).toBe(0);
        expect(
          (
            await mine.bulkReplace([
              { ...row, id: "ia1" },
              { ...row, id: "ib1" },
            ])
          ).matchedCount,
        ).toBe(1);
        for (const tenantId of ["b", "zz"]) {
          expect(await code(mine.updateOne({ id: "ia1", tenantId }))).toBe("OWNER_MISMATCH");
          expect(await code(mine.updateOne({ id: "ib1", tenantId }))).toBe("OWNER_MISMATCH");
          expect(await code(mine.updateMany({}, { tenantId }))).toBe("OWNER_MISMATCH");
          expect(await code(mine.replaceOne({ ...row, id: "ia1", tenantId }))).toBe(
            "OWNER_MISMATCH",
          );
        }
        expect(await code(mine.updateMany({}, { tenantId: null } as Row))).not.toBe("no error");
      });
      expect(await all("OwInvoice").findById("ia1")).toMatchObject({
        tenantId: "a",
        state: "new",
        amount: 5,
      });
    });

    it("replaces many rows of the owner only", async () => {
      await onlyMine(async () => {
        const result = await of("OwTag").replaceMany({ id: { $exists: true } }, { label: "all" });
        expect(result.matchedCount).toBe(1);
        expect(await code(of("OwTag").replaceMany({}, { label: "all", tenantId: "b" }))).toBe(
          "OWNER_MISMATCH",
        );
      });
      expect(await all("OwTag").findById("ta")).toMatchObject({ tenantId: "a", label: "all" });
    });

    it("limits a write to the first of the owner's rows", async () => {
      await onlyMine(async () => {
        const result = await of("OwInvoice").updateMany(
          {},
          { state: "claimed" },
          { limit: 1, sort: { amount: -1 } },
        );
        expect(result.matchedCount).toBe(1);
      });
      expect((await all("OwInvoice").findById("ia2")).state).toBe("claimed");
    });

    it("deletes the owner's rows only", async () => {
      const mine = of("OwLine");
      await onlyMine(async () => {
        expect((await mine.deleteOne("lb1")).deletedCount).toBe(0);
        expect((await mine.deleteOne("nope")).deletedCount).toBe(0);
        expect((await mine.deleteOne("la1")).deletedCount).toBe(1);
        expect((await mine.deleteMany({ id: "lbx" })).deletedCount).toBe(0);
        expect(
          (await mine.deleteMany({ invoice: { $some: { state: "open" } } })).deletedCount,
        ).toBe(1);
        expect((await mine.deleteMany({})).deletedCount).toBe(1);
      });
      expect(await mine.count({ filter: {} })).toBe(0);
    });

    it("tells nothing about the version of somebody else's row", async () => {
      const mine = of("OwInvoice");
      await onlyMine(async () => {
        for (const id of ["ib1", "nope"]) {
          expect((await mine.updateOne({ id, amount: 1, $cas: { version: 0 } })).matchedCount).toBe(
            0,
          );
          expect((await mine.updateOne({ id, amount: 1, $cas: { version: 7 } })).matchedCount).toBe(
            0,
          );
        }
        const stale = await Promise.all(
          ["ib1", "nope"].flatMap((id) =>
            [0, 7].map((version) => refusal(mine.touchMany([{ id, version }]))),
          ),
        );
        expect(stale[0]).not.toBe("no error");
        for (const answer of stale) expect(answer).toEqual(stale[0]);
        expect((await mine.touchMany([{ id: "ia1", version: 0 }])).matchedCount).toBe(1);
      });
      expect((await mine.findById("ia1")).version).toBe(1);
    });

    it("patches a list inside a row of the owner only", async () => {
      const mine = of("OwInvoice");
      await onlyMine(async () => {
        expect((await mine.updateOne({ id: "ia1", marks: { $insert: ["y"] } })).matchedCount).toBe(
          1,
        );
        expect((await mine.updateOne({ id: "ib1", marks: { $insert: ["y"] } })).matchedCount).toBe(
          0,
        );
      });
      expect((await mine.findById("ia1")).marks).toEqual(["x", "y"]);
    });

    it("gives a guard and a check the owner's rows only", async () => {
      const mine = of("OwInvoice");
      const seen: unknown[] = [];
      await onlyMine(() =>
        mine.bulkUpdate(
          [
            { id: "ia1", amount: 3 },
            { id: "ib1", amount: 3 },
          ],
          {
            guard: async (ctx: any) => {
              seen.push(await ctx.currentAll());
            },
          },
        ),
      );
      expect((seen[0] as Array<Row | null>).map((row) => row?.id ?? null)).toEqual(["ia1", null]);
      // a guard cannot hand the row over either
      expect(
        await code(
          mine.updateOne(
            { id: "ia1", amount: 4 },
            {
              guard: (ctx: any) => {
                ctx.rows[0].tenantId = "b";
              },
            },
          ),
        ),
      ).toBe("OWNER_MISMATCH");
    });

    it("writes related rows of the owner only", async () => {
      const mine = of("OwInvoice");
      await onlyMine(async () => {
        // lbx hangs on ia1 but is b's: it is neither replaced nor removed
        await mine.replaceOne({
          id: "ia1",
          number: 1,
          state: "s",
          amount: 1,
          lines: [{ id: "la1", amount: 40 }],
        });
        await mine.updateOne({
          id: "ia1",
          lines: { $upsert: [{ id: "la9", amount: 9 }], $remove: [{ id: "lbx" }] },
        });
        await mine
          .updateOne({ id: "ia1", lines: { $update: [{ id: "lbx", amount: 1 }] } })
          .catch(() => undefined);
        // an upsert on the key of somebody else's row must not touch it
        await mine
          .updateOne({ id: "ia1", lines: { $upsert: [{ id: "lb1", amount: 1 }] } })
          .catch(() => undefined);
        // the customer of ia2 is b's
        await mine.updateOne({ id: "ia2", customer: { name: "mine now" } }).catch(() => undefined);
        expect(
          await code(
            mine.updateOne({
              id: "ia1",
              lines: { $insert: [{ id: "q", amount: 1, tenantId: "b" }] },
            }),
          ),
        ).toBe("OWNER_MISMATCH");
      });
      const lines = await all("OwLine").findMany({
        filter: { invoiceId: "ia1", tenantId: "a" },
        controls: {},
      });
      expect(ids(lines)).toEqual(["la1", "la9"]);
    });
  });

  it("keeps an owner of two fields apart in both", async () => {
    const mine = of("OwBook", { tenantId: "a", bookId: 1 });
    expect(ids(await mine.findMany({ filter: {}, controls: {} }))).toEqual(["k1"]);
    expect((await mine.updateMany({}, { title: "mine" })).matchedCount).toBe(1);
    await mine.insertOne({ id: "k9", title: "new" });
    expect(await all("OwBook").findById("k9")).toMatchObject({ tenantId: "a", bookId: 1 });
    expect(await code(mine.insertOne({ id: "k10", title: "new", bookId: 2 }))).toBe(
      "OWNER_MISMATCH",
    );
    expect((await mine.deleteMany({})).deletedCount).toBe(2);
    expect(ids(await all("OwBook").findMany({ filter: {}, controls: {} }))).toEqual(["k2", "k3"]);
  });

  describe("views", () => {
    it("without the owner are read by ofAll only", async () => {
      const view = getWorld().space.getView(getWorld().fx.OwAmounts) as any;
      expect(await code(view.findMany({ filter: {}, controls: {} }))).toBe("OWNER_MISSING");
      expect(() => view.of("a")).toThrow(expect.objectContaining({ code: "OWNER_MISSING" }));
      expect(await view.ofAll().count({ filter: {} })).toBe(4);
    });

    it.skipIf(!options.views)("have the owner of their entry table", async () => {
      expect(await of("OwOpen").findMany({ filter: {}, controls: {} })).toMatchObject([
        { id: "ia1", owner: "a", amount: 10 },
      ]);
      expect(ids(await of("OwOpenBig", "b").findMany({ filter: {}, controls: {} }))).toEqual([
        "ib1",
      ]);
      expect(await of("OwOpenBig").count({ filter: {} })).toBe(0);
      const totals = await of("OwTotals").findMany({
        filter: {},
        controls: { $sort: { state: 1 } },
      });
      expect(totals.map((row: Row) => [row.tenantId, row.state, row.total])).toEqual([
        ["a", "open", 10],
        ["a", "paid", 20],
      ]);
      const tied = await of("OwTied").findMany({ filter: {}, controls: { $sort: { id: 1 } } });
      expect(tied.map((row: Row) => [row.id, row.customerName ?? null])).toEqual([
        ["ia1", "Ann"],
        ["ia2", null],
      ]);
      // the author vouches for the join: the row is a's, the name shown is not
      expect(ids(await of("OwVouched").findMany({ filter: {}, controls: {} }))).toEqual([
        "ia1",
        "ia2",
      ]);
      const { space, fx } = getWorld();
      for (const name of ["OwLoose", "OwTenantInvoices"]) {
        expect(() => (space.getView(fx[name]) as any).of("a")).toThrow(
          expect.objectContaining({ code: "OWNER_MISSING" }),
        );
      }
    });

    it.skipIf(!options.views)("lead to the owner's rows of the table they write to", async () => {
      const mine = of("OwRows");
      expect(ids(await mine.findMany({ filter: {}, controls: {} }))).toEqual(["ia1", "ia2"]);
      expect(await mine.entryTable.count({ filter: {} })).toBe(2);
      const view = getWorld().space.getView(getWorld().fx.OwRows) as any;
      expect(await code(view.entryTable.count({ filter: {} }))).toBe("OWNER_MISSING");
    });
  });
}
