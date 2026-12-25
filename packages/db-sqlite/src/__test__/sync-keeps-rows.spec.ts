import { DbSpace } from "@atscript/db";
import { SchemaSync, type TSyncOptions } from "@atscript/db/sync";
import { afterEach, beforeAll, beforeEach, expect, it } from "vite-plus/test";

import { BetterSqlite3Driver } from "../better-sqlite3-driver";
import { SqliteAdapter } from "../sqlite-adapter";
import { prepareFixtures } from "./test-utils";

let fx: any;
let driver: BetterSqlite3Driver;
beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/sync-keeps-rows.as");
});
beforeEach(() => {
  driver = new BetterSqlite3Driver(":memory:");
});
afterEach(() => driver.close());

const space = () => new DbSpace(() => new SqliteAdapter(driver));
const sync = (types: string[], opts: TSyncOptions = {}) =>
  new SchemaSync(space()).run(
    types.map((t) => fx[t]),
    { onError: "silent", ...opts },
  );
const rows = (table: string) => driver.all(`SELECT * FROM "${table}" ORDER BY id`);
const tracked = () =>
  JSON.parse(
    driver.get<{ value: string }>(
      "SELECT value FROM __atscript_control WHERE _id = 'synced_tables'",
    )!.value,
  ).map((t: { name: string }) => t.name);

// WHY: a failed sync tracked the table all the same, so a sync without the model deleted a table
// that sync had never managed.
it("a table of the user's own with a model's name is not tracked when its sync fails", async () => {
  driver.exec("CREATE TABLE sk_customers (id INT PRIMARY KEY, name TEXT, zip INT)");
  driver.exec("INSERT INTO sk_customers VALUES (1, 'Ann', 1000)");
  const own = rows("sk_customers");
  expect((await sync(["SkCustomers", "SkOther"])).status).toBe("failed");
  expect(tracked()).toEqual(["sk_other"]);
  expect((await sync(["SkOther"])).status).toBe("synced");
  expect(rows("sk_customers")).toEqual(own);
});

it("a table that sync manages stays tracked when a later sync of it fails", async () => {
  await sync(["SkCustomers", "SkOther"]);
  driver.exec("ALTER TABLE sk_customers DROP COLUMN zip");
  driver.exec("ALTER TABLE sk_customers ADD COLUMN zip INT");
  expect((await sync(["SkCustomers", "SkOther"], { force: true })).status).toBe("failed");
  expect(tracked()).toEqual(["sk_customers", "sk_other"]);
});

// WHY: DROP TABLE applies the delete rule of the tables that refer to it: the orders were deleted
// and the keys of the invoices emptied, and the plan said nothing of either.
it("'drop' empties the table of the model only", async () => {
  const children = ["SkOrders", "SkInvoices"];
  await sync(["SkCustomers", ...children]);
  driver.exec("INSERT INTO sk_customers (id, name, zip) VALUES (1, 'Ann', '1000')");
  driver.exec('INSERT INTO sk_orders (id, "customerId") VALUES (10, 1)');
  driver.exec('INSERT INTO sk_invoices (id, "payerId") VALUES (20, 1)');
  expect((await sync(["SkCustomersDropped", ...children])).status).toBe("synced");
  expect(rows("sk_customers")).toEqual([]);
  expect(rows("sk_orders")).toEqual([{ id: 10, customerId: 1 }]);
  expect(rows("sk_invoices")).toEqual([{ id: 20, payerId: 1 }]);
  expect(driver.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 });
});

// WHY: SQLite keeps a text in a number column: the sync passed, the JSON column was gone, and the
// number read back as a text.
it("a JSON column that holds no number for a number column fails the table and stays", async () => {
  await sync(["SkPlacesJson"]);
  const old = space().getTable(fx.SkPlacesJson) as any;
  await old.insertMany([
    { id: 1, addr: { city: "Rome", zip: "100" } },
    { id: 2, addr: { city: "Oslo", zip: "N-2" } },
  ]);
  const failed = await sync(["SkPlaces"]);
  expect(failed.status).toBe("failed");
  expect(failed.entries[0].errors.join()).toContain(
    'column "addr__zip" of "sk_places" becomes a number, but holds "N-2"',
  );
  expect(await old.findById(2)).toEqual({ id: 2, addr: { city: "Oslo", zip: "N-2" } });

  await old.updateOne({ id: 2, addr: { city: "Oslo", zip: "2" } });
  expect((await sync(["SkPlaces"])).status).toBe("synced");
  expect(await (space().getTable(fx.SkPlaces) as any).findMany({})).toEqual([
    { id: 1, addr: { city: "Rome", zip: 100 } },
    { id: 2, addr: { city: "Oslo", zip: 2 } },
  ]);
});

// WHY: the copied rows had no value for the new column: `NOT NULL constraint failed`.
it("a rebuild fills the fields that the same sync adds", async () => {
  await sync(["SkCustomers"]);
  await (space().getTable(fx.SkCustomers) as any).insertMany([
    { id: 1, name: "Ann", zip: "1000", note: "n" },
    { id: 2, name: "Bob", zip: "2000" },
  ]);
  const { status, entries } = await sync(["SkCustomersGrown"]);
  expect([status, entries[0].errors, entries[0].recreated]).toEqual(["synced", [], true]);
  expect(entries[0].columnsAdded).toEqual(
    expect.arrayContaining(["extra", "count", "tags", "token", "since", "state", "hint"]),
  );
  const grown = await (space().getTable(fx.SkCustomersGrown) as any).findMany({});
  const added = { extra: "", count: 0, tags: [], state: "new" };
  expect(grown).toEqual([
    expect.objectContaining({ id: 1, name: "Ann", zip: "1000", note: "n", ...added }),
    expect.objectContaining({ id: 2, name: "Bob", zip: "2000", note: "", ...added }),
  ]);
  expect(grown[0].token).toMatch(/^[0-9a-f-]{36}$/);
  expect(grown[1].token).not.toBe(grown[0].token);
  expect(Math.abs(Date.now() - grown[0].since)).toBeLessThan(60_000);

  const plan = await new SchemaSync(space()).plan([fx.SkCustomersGrown], { force: true });
  expect([plan.entries[0].status, plan.entries[0].defaultChanges]).toEqual(["in-sync", []]);
});

// WHY: an empty list (a wrong import, a filter that finds nothing) deleted every table.
it("a sync without models is refused while tables are tracked", async () => {
  expect((await sync([])).status).toBe("synced");
  await sync(["SkCustomers", "SkOther"]);
  driver.exec("INSERT INTO sk_other (id) VALUES (1)");
  const message =
    "No models given: this would delete every table that sync made (sk_customers, sk_other). Pass the models, or drop the tables yourself.";
  const plan = await new SchemaSync(space()).plan([]);
  expect(plan.entries.flatMap((e) => e.errors)).toEqual([message]);
  for (const force of [false, true]) {
    const result = await sync([], { force });
    expect(result.status).toBe("refused");
    expect(result.entries.flatMap((e) => e.errors)).toEqual([message]);
  }
  expect(tracked()).toEqual(["sk_customers", "sk_other"]);
  expect((await sync([], { safe: true })).status).toBe("synced");
  expect(rows("sk_other")).toEqual([{ id: 1 }]);
  expect((await sync(["SkOther"])).status).toBe("synced");
  expect(tracked()).toEqual(["sk_other"]);
});
