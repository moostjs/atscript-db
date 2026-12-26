import { expect, it } from "vite-plus/test";

import { allRows, type TOwnerWorld } from "./owner-cases";

/**
 * One property over random data of two owners, `a` and `b`: whatever is asked
 * of the tables of `a`,
 *
 * - every row that comes back, at any depth, is a row of `a`;
 * - the answer does not depend on the rows of `b` — it stays the same when
 *   all of them are changed, some are removed and new ones are added;
 * - no write changes a row of `b`, and every row it leaves behind for `a` is
 *   still one of `a`.
 *
 * The data links rows of the two owners to each other at random, as an app
 * without this feature could have done.
 */

type Row = Record<string, any>;

interface TRandom {
  int(max: number): number;
  pick<T>(list: readonly T[]): T;
  chance(p: number): boolean;
}

/** A small seeded generator (mulberry32): a failure names the seed that repeats it. */
function random(seed: number): TRandom {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(next() * max);
  return { int, pick: (list) => list[int(list.length)]!, chance: (p) => next() < p };
}

const OWNERS = ["a", "b"] as const;
const STATES = ["open", "paid", "late"];
const NAMES = ["Ann", "Bea", "Cy"];
const TABLES = ["OwInvoiceTag", "OwLine", "OwInvoice", "OwTag", "OwCustomer"];

/** Ids look alike for both owners: `ca1` and `cb1`. */
const ID = {
  customer: (r: TRandom, owner?: string) => `c${owner ?? r.pick(OWNERS)}${r.int(3)}`,
  invoice: (r: TRandom, owner?: string) => `i${owner ?? r.pick(OWNERS)}${r.int(4)}`,
  line: (r: TRandom, owner?: string) => `l${owner ?? r.pick(OWNERS)}${r.int(6)}`,
};

async function fill(world: TOwnerWorld, r: TRandom): Promise<void> {
  for (const name of ["OwBook", "OwNote", ...TABLES]) await allRows(world, name).deleteMany({});
  const tenants = allRows(world, "OwTenant");
  await tenants.deleteMany({});
  await tenants.insertMany(OWNERS.map((id) => ({ id, name: id })));
  const each = (count: number, row: (owner: string, i: number) => Row) =>
    OWNERS.flatMap((tenantId) =>
      Array.from({ length: count }, (_, i) => ({ tenantId, ...row(tenantId, i) })),
    );
  await allRows(world, "OwCustomer").insertMany(
    each(3, (o, i) => ({ id: `c${o}${i}`, code: `c${i}`, name: r.pick(NAMES) })),
  );
  await allRows(world, "OwTag").insertMany(
    each(2, (o, i) => ({ id: `t${o}${i}`, label: r.pick(NAMES) })),
  );
  await allRows(world, "OwInvoice").insertMany(
    each(4, (o, i) => ({
      id: `i${o}${i}`,
      number: i,
      ...(r.chance(0.8) ? { customerId: ID.customer(r) } : {}),
      state: r.pick(STATES),
      amount: r.int(6) * 10,
    })),
  );
  await allRows(world, "OwLine").insertMany(
    each(6, (o, i) => ({ id: `l${o}${i}`, invoiceId: ID.invoice(r), amount: r.int(5) })),
  );
  await allRows(world, "OwInvoiceTag").insertMany(
    each(5, (o, i) => ({
      id: `x${o}${i}`,
      invoiceId: ID.invoice(r),
      tagId: `t${r.pick(OWNERS)}${r.int(2)}`,
    })),
  );
}

/** Everything about the rows of `b` that can change, changed. */
async function stir(world: TOwnerWorld, r: TRandom): Promise<void> {
  const b = { tenantId: "b" };
  await allRows(world, "OwInvoice").updateMany(b, { state: r.pick(STATES), amount: 10 * r.int(6) });
  await allRows(world, "OwCustomer").updateMany(b, { name: r.pick(NAMES) });
  await allRows(world, "OwTag").updateMany(b, { label: r.pick(NAMES) });
  await allRows(world, "OwInvoiceTag").deleteMany(b);
  await allRows(world, "OwLine").deleteMany({ $and: [b, { amount: { $gt: 1 } }] });
  await allRows(world, "OwInvoice").insertOne({
    ...b,
    id: "ib9",
    number: 9,
    customerId: "ca0",
    state: "open",
    amount: 5,
  });
  await allRows(world, "OwLine").insertMany(
    [0, 1, 2, 3].map((i) => ({ ...b, id: `lb9${i}`, invoiceId: `ia${i}`, amount: i })),
  );
  await allRows(world, "OwInvoiceTag").insertOne({
    ...b,
    id: "xb9",
    invoiceId: "ia0",
    tagId: "ta0",
  });
}

function condition(r: TRandom, field: string, value: () => unknown): Row {
  switch (r.int(5)) {
    case 0: {
      return { [field]: value() };
    }
    case 1: {
      return { [field]: { $ne: value() } };
    }
    case 2: {
      return { [field]: { $in: [value(), value()] } };
    }
    case 3: {
      return { [field]: { $gte: value() } };
    }
    default: {
      return { [field]: { $exists: r.chance(0.7) } };
    }
  }
}

/** A random filter on invoices, relations included. */
function invoiceFilter(r: TRandom, depth = 2): Row {
  if (depth > 0 && r.chance(0.5)) {
    const parts = () => [invoiceFilter(r, depth - 1), invoiceFilter(r, depth - 1)];
    const op = r.pick(["$and", "$or", "$or", "$not"]);
    return op === "$not" ? { $not: invoiceFilter(r, depth - 1) } : { [op]: parts() };
  }
  const nested = r.pick(["$some", "$none"]);
  switch (r.int(9)) {
    case 0:
    case 1: {
      return condition(r, "tenantId", () => r.pick(OWNERS));
    }
    case 2: {
      return condition(r, "id", () => ID.invoice(r));
    }
    case 3: {
      return condition(r, "state", () => r.pick(STATES));
    }
    case 4: {
      return condition(r, "amount", () => 10 * r.int(6));
    }
    case 5: {
      return {
        lines: { [nested]: condition(r, r.pick(["amount", "amount", "tenantId"]), () => r.int(5)) },
      };
    }
    case 6: {
      return { customer: { [nested]: condition(r, "name", () => r.pick(NAMES)) } };
    }
    case 7: {
      return { tags: { [nested]: condition(r, "label", () => r.pick(NAMES)) } };
    }
    default: {
      return {
        customer: {
          [nested]: { invoices: { [nested]: condition(r, "amount", () => 10 * r.int(6)) } },
        },
      };
    }
  }
}

function controls(r: TRandom): Row {
  // (the key last: a total order, so that a page is the same page every time)
  const out: Row = {
    $sort: { [r.pick(["state", "amount", "customerId"])]: r.pick([1, -1]), id: 1 },
  };
  if (r.chance(0.4)) out.$limit = 1 + r.int(4);
  if (out.$limit && r.chance(0.3)) out.$skip = r.int(2);
  if (r.chance(0.7)) {
    const sort = { $sort: { id: 1 } };
    out.$with = [
      { name: "lines", controls: { ...sort, ...(r.chance(0.3) ? { $limit: 1 } : {}) } },
      {
        name: "customer",
        controls: {
          $with: [
            { name: "invoices", controls: { ...sort, $with: [{ name: "tags", controls: sort }] } },
          ],
        },
      },
      { name: "tags", controls: sort },
    ].filter(() => r.chance(0.7));
  }
  return out;
}

/** A random read of `a`: what it answers, as a value to compare. */
function randomRead(r: TRandom): {
  name: string;
  run: (of: (name: string) => any) => Promise<unknown>;
} {
  const filter = invoiceFilter(r);
  const query = { filter, controls: controls(r) };
  const id = ID.invoice(r);
  const total = { $fn: "sum", $field: "amount", $as: "total" };
  const [name, run] = r.pick<[string, (of: (name: string) => any) => Promise<unknown>]>([
    ["findMany", (of) => of("OwInvoice").findMany(query)],
    ["findManyWithCount", (of) => of("OwInvoice").findManyWithCount(query)],
    ["findOne", (of) => of("OwInvoice").findOne(query)],
    ["count", (of) => of("OwInvoice").count({ filter })],
    [
      "findById",
      (of) => of("OwInvoice").findById(id, { controls: { $with: query.controls.$with } }),
    ],
    [
      "aggregate",
      (of) =>
        of("OwInvoice").aggregate({
          filter,
          controls: {
            $groupBy: ["tenantId", "state"],
            $select: ["tenantId", "state", total],
            $sort: { state: 1 },
          },
        }),
    ],
    [
      "lines",
      (of) =>
        of("OwLine").findMany({
          filter: { invoice: { $some: filter } },
          controls: { $sort: { id: 1 }, $with: [{ name: "invoice" }] },
        }),
    ],
  ]);
  return { name: `${name} ${JSON.stringify({ query, id })}`, run };
}

/** Every `tenantId` in an answer. */
function ownersIn(value: unknown, into = new Set<unknown>()): Set<unknown> {
  if (Array.isArray(value)) for (const item of value) ownersIn(item, into);
  else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "tenantId") into.add(item);
      else ownersIn(item, into);
    }
  }
  return into;
}

/** A random write of `a`; it may name rows of `b`, and may be refused. */
function randomWrite(r: TRandom): {
  name: string;
  run: (of: (name: string) => any) => Promise<unknown>;
} {
  const filter = invoiceFilter(r);
  const id = ID.invoice(r);
  const line = () => ({ id: ID.line(r), amount: r.int(9) });
  const owner = r.chance(0.2) ? { tenantId: r.pick(OWNERS) } : {};
  const patch = { state: r.pick(STATES), ...owner };
  const row = { id, number: r.int(12), state: "new", amount: 1, ...owner };
  const limit = r.chance(0.3) ? { limit: 1 } : {};
  const [name, run] = r.pick<[string, (of: (name: string) => any) => Promise<unknown>]>([
    ["updateMany", (of) => of("OwInvoice").updateMany(filter, patch, limit)],
    ["updateMany inc", (of) => of("OwInvoice").updateMany(filter, { amount: { $inc: 1 } })],
    ["updateOne", (of) => of("OwInvoice").updateOne({ id, ...patch })],
    [
      "bulkUpdate",
      (of) =>
        of("OwInvoice").bulkUpdate([
          { id, ...patch },
          { id: ID.invoice(r), amount: { $inc: 1 } },
        ]),
    ],
    [
      "updateOne lines",
      (of) =>
        of("OwInvoice").updateOne({
          id,
          lines: { [r.pick(["$upsert", "$insert", "$update", "$remove"])]: [line(), line()] },
        }),
    ],
    [
      "updateOne customer",
      (of) => of("OwInvoice").updateOne({ id, customer: { name: "changed" } }),
    ],
    ["updateOne link", (of) => of("OwInvoice").updateOne({ id, customerId: ID.customer(r) })],
    ["replaceOne", (of) => of("OwInvoice").replaceOne(row)],
    ["replaceOne lines", (of) => of("OwInvoice").replaceOne({ ...row, lines: [line(), line()] })],
    ["insertOne", (of) => of("OwInvoice").insertOne({ ...row, lines: [line()] })],
    [
      "insertMany ignore",
      (of) =>
        of("OwInvoice").insertMany([row, { ...row, id: "ia7", number: 7 }], {
          onConflict: "ignore",
        }),
    ],
    ["deleteOne", (of) => of("OwLine").deleteOne(ID.line(r))],
    ["deleteMany", (of) => of("OwLine").deleteMany({ invoice: { $some: filter } })],
    ["delete invoices", (of) => of("OwInvoice").deleteMany(filter)],
    ["replaceMany", (of) => of("OwTag").replaceMany({ label: { $in: NAMES } }, { label: "all" })],
    ["touchMany", (of) => of("OwInvoice").touchMany([{ id, version: r.int(2) }])],
  ]);
  return { name: `${name} ${JSON.stringify({ filter, id, patch, row })}`, run };
}

async function rowsOf(world: TOwnerWorld, filter: Row): Promise<Record<string, Row[]>> {
  const out: Record<string, Row[]> = {};
  for (const name of TABLES) {
    out[name] = await allRows(world, name).findMany({ filter, controls: { $sort: { id: 1 } } });
  }
  return out;
}

/** The foreign keys of `rows` that name a row of `b`. */
function linksToB(rows: Record<string, Row[]>): string[] {
  return Object.entries(rows).flatMap(([table, list]) =>
    list.flatMap((row) =>
      ["customerId", "invoiceId", "tagId"]
        .filter((key) => /^[cit]b/.test(row[key] ?? ""))
        .map((key) => `${table} ${row.id} ${key} ${row[key]}`),
    ),
  );
}

/** `rounds` worlds of random data, with a number of reads and writes in each. */
export function ownerProperty(getWorld: () => TOwnerWorld, rounds: number): void {
  it(`is kept apart from every other owner by any read and write (${rounds} random worlds)`, async () => {
    const world = getWorld();
    const of = (name: string) => (getWorld().space.get(world.fx[name]) as any).of("a");
    let answered = 0;
    let written = 0;
    for (let seed = 1; seed <= rounds; seed++) {
      const r = random(seed);
      await fill(world, r);

      const reads = Array.from({ length: 12 }, () => randomRead(r));
      const before: unknown[] = [];
      for (const read of reads) {
        const answer = await read.run(of);
        if (ownersIn(answer).size > 0) answered++;
        expect(
          [...ownersIn(answer)].filter((o) => o !== "a"),
          `seed ${seed}: ${read.name}`,
        ).toEqual([]);
        before.push(answer);
      }
      await stir(world, r);
      for (const [i, read] of reads.entries()) {
        expect(await read.run(of), `seed ${seed}: ${read.name}`).toEqual(before[i]);
      }

      // A database cascades over its foreign keys whoever owns the rows: no line of b under an invoice of a
      const lines = await allRows(world, "OwLine").findMany({ filter: {}, controls: {} });
      const crossed = lines.filter((l: Row) => l.tenantId === "b" && l.invoiceId.startsWith("ia"));
      if (crossed.length > 0) {
        await allRows(world, "OwLine").deleteMany({ id: { $in: crossed.map((l: Row) => l.id) } });
      }
      const theirs = await rowsOf(world, { tenantId: { $ne: "a" } });
      for (let i = 0; i < 12; i++) {
        const write = randomWrite(r);
        const mine = await rowsOf(world, { tenantId: "a" });
        const refused = await write.run(of).then(
          () => undefined,
          (error: Error) => error,
        );
        // refused for a reason of its own, never by a failure of the library
        if (refused) expect(refused, `seed ${seed}: ${write.name}`).toHaveProperty("errors");
        expect(
          await rowsOf(world, { tenantId: { $ne: "a" } }),
          `seed ${seed}: ${write.name}`,
        ).toEqual(theirs);
        const now = await rowsOf(world, { tenantId: "a" });
        // … and no row of `a` leads to one of `b` that did not before
        expect(
          linksToB(now).filter((link) => !linksToB(mine).includes(link)),
          `seed ${seed}: ${write.name}`,
        ).toEqual([]);
        if (JSON.stringify(mine) !== JSON.stringify(now)) written++;
      }
    }
    // the reads found rows and the writes wrote some: the property held for a reason
    expect(answered).toBeGreaterThan(rounds);
    expect(written).toBeGreaterThan(rounds);
  });
}
