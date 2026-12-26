/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import type { DbSpace, FilterExpr } from "@atscript/db";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import { syncSchema } from "@atscript/db/sync";
import { Get, HttpError, Post } from "@moostjs/event-http";
import { useRouteParams } from "@wooksjs/event-core";
import { useHeaders } from "@wooksjs/event-http";
import { getMoostInfact, Inherit } from "moost";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { allRows, ownerTables, ownerViews, seedOwners } from "../../../db/test-kit/owner-cases";
import { DbActionIDs } from "../actions/db-action-ids.decorator";
import { DbActionRow } from "../actions/db-action-row.decorator";
import { DbAction } from "../actions/db-action.decorator";
import { DbActionsFrom } from "../actions/db-actions-from.decorator";
import { DbActionTarget, type TDbActionTarget } from "../actions/target";
import { AsDbReadableController } from "../as-db-readable.controller";
import { AsDbController } from "../as-db.controller";
import { ReadableController, TableController, ViewController } from "../decorators";
import { ALL_OWNERS } from "../row-owner";
import { ClientValidator } from "../../../db-client/src/validator";
import { bootHttp, prepareFixtures, type THttpSend } from "./test-utils";

let fx: Record<string, any>;
let space: DbSpace;
let send: THttpSend;
/** How often a controller asked for the owner. */
let asked = 0;

const NEUTRAL = "The owner of the data is not known";

/** The tenant of the request — read asynchronously, like a session. */
async function tenant(): Promise<string> {
  asked++;
  const id = useHeaders()["x-tenant"] as string | undefined;
  await new Promise((resolve) => setTimeout(resolve, id === "a" ? 3 : 1));
  if (id === undefined) throw new HttpError(401);
  return id;
}

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/owned.as");
  space = createSqlite(":memory:");
  await syncSchema(space, [...ownerTables(fx), ...ownerViews(fx, true)]);
  getMoostInfact()._cleanup();
  send = await bootHttp(...controllers());
});

beforeEach(async () => {
  await seedOwners({ space, fx });
  asked = 0;
});

function controllers(): Function[] {
  @TableController(space.getTable(fx.OwInvoice) as never, "invoices")
  @Inherit()
  class Invoices extends AsDbController {
    protected override rowOwner() {
      return tenant();
    }
    @Get("mine")
    mine() {
      return this.table.count({ filter: {} } as never);
    }
    @Post("actions/pay")
    @DbAction("pay", {
      label: "Pay",
      requiredFields: ["state"],
      disabled: (rows: any[]) => rows.map((r) => r.state === "paid"),
    })
    pay(@DbActionRow() row: any) {
      return this.table.updateOne({ id: row.id, state: "paid" } as never);
    }
    @Post("actions/mark")
    @DbAction("mark", { label: "Mark", queryTarget: { maxRows: 50 }, onDisabledRows: "skip" })
    async mark(@DbActionIDs() ids: Array<{ id: string }>) {
      for (const { id } of ids) await this.table.updateOne({ id, state: "marked" } as never);
      return { marked: ids.map(({ id }) => id) };
    }
    @Post("actions/sweep")
    @DbAction("sweep", { label: "Sweep", queryTarget: { maxRows: 50, batchSize: 1 } })
    async sweep(@DbActionTarget() target: TDbActionTarget) {
      for await (const batch of target.batches()) {
        for (const { id } of batch.ids as Array<{ id: string }>)
          await this.table.updateOne({ id, state: "swept" } as never);
      }
      return target.summary();
    }
    @Post("actions/close-year")
    @DbAction("close-year", { label: "Close the year" })
    closeYear() {
      return this.table.updateMany({}, { state: "closed" } as never);
    }
  }

  @TableController(space.getTable(fx.OwCustomer) as never, "customers")
  @Inherit()
  class Customers extends AsDbController {
    protected override rowOwner() {
      return tenant();
    }
    protected override transformFilter(filter: FilterExpr): FilterExpr {
      return { $or: [filter, { tenantId: "b" }] } as FilterExpr; // a careless hook
    }
  }

  @TableController(space.getTable(fx.OwInvoice) as never, "tenants/:tenant/invoices")
  @Inherit()
  class ByRoute extends AsDbController {
    protected override rowOwner() {
      return useRouteParams<{ tenant: string }>().get("tenant") as string;
    }
  }

  @ViewController(space.getView(fx.OwOpen) as never, "open")
  @DbActionsFrom(() => Invoices, { actions: ["pay", "mark"] })
  @Inherit()
  class Open extends AsDbReadableController {
    protected override rowOwner() {
      return tenant();
    }
  }

  @TableController(space.getView(fx.OwRows) as never, "rows")
  @Inherit()
  class Rows extends AsDbController {
    protected override rowOwner() {
      return tenant();
    }
  }

  @TableController(space.getTable(fx.OwInvoice) as never, "ops/invoices")
  @Inherit()
  class Operator extends AsDbController {
    protected override rowOwner() {
      return ALL_OWNERS;
    }
  }

  @ReadableController(space.getView(fx.OwLoose) as never, "ops/loose")
  @Inherit()
  class Loose extends AsDbReadableController {
    protected override rowOwner() {
      return ALL_OWNERS;
    }
  }

  @ReadableController(space.getView(fx.OwAmounts) as never, "amounts")
  @Inherit()
  class Amounts extends AsDbReadableController {
    protected override rowOwner() {
      return tenant();
    }
  }

  @TableController(space.getTable(fx.OwTenant) as never, "tenants")
  @Inherit()
  class Tenants extends AsDbController {
    protected override async rowOwner() {
      return { tenantId: await tenant() };
    }
  }

  @TableController(space.getTable(fx.OwInvoice) as never, "named")
  @Inherit()
  class Named extends AsDbController {
    protected override rowOwner() {
      return JSON.parse(String(useHeaders()["x-owner"]));
    }
  }

  @ReadableController(space.getTable(fx.OwTenant) as never, "bare-tenants")
  @Inherit()
  class BareTenants extends AsDbReadableController {}

  @ReadableController(space.getTable(fx.OwBook) as never, "books")
  @Inherit()
  class Books extends AsDbReadableController {
    protected override rowOwner() {
      return { tenantId: String(useHeaders()["x-tenant"]), bookId: 1 };
    }
  }

  return [
    Invoices,
    Customers,
    ByRoute,
    Open,
    Rows,
    Operator,
    Loose,
    Amounts,
    Tenants,
    Named,
    BareTenants,
    Books,
  ];
}

const as = (id: string) => (method: string, path: string, body?: unknown) =>
  send(method, path, body, { "x-tenant": id });
const a = as("a");
const b = as("b");
const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
const stored = (id: string) => allRows({ space, fx }, "OwInvoice").findById(id);
/** The rows of `b`, before and after. */
const theirs = async () =>
  Promise.all(
    ["OwInvoice", "OwCustomer", "OwLine"].map((name) =>
      allRows({ space, fx }, name).findMany({
        filter: { tenantId: "b" },
        controls: { $sort: { id: 1 } },
      }),
    ),
  );

describe("rowOwner() — reads", () => {
  it("answers every read route with the rows of the request's owner", async () => {
    expect(ids((await a("GET", "/invoices/query")).body)).toEqual(["ia1", "ia2"]);
    expect(ids((await b("GET", "/invoices/query")).body)).toEqual(["ib1", "ib2"]);
    expect((await a("GET", "/invoices/pages?$size=1")).body).toMatchObject({ count: 2, pages: 2 });
    expect((await a("GET", "/invoices/query?$count=true")).body).toBe(2);
    expect((await a("GET", "/invoices/query?$select=sum(amount)")).body[0]).toEqual({
      sum_amount: 30,
    });
    expect((await a("GET", "/invoices/mine")).body).toBe(2);
    expect(asked).toBe(6);
  });

  it("takes an object that names the one owner field", async () => {
    const named = (owner: object, method: string, path: string, body?: unknown) =>
      send(method, path, body, { "x-owner": JSON.stringify(owner) });
    const mine = { tenantId: "a" };
    expect(ids((await named(mine, "GET", "/named/query")).body)).toEqual(["ia1", "ia2"]);
    expect((await named(mine, "GET", "/named/one/ib1")).status).toBe(404);
    const before = await theirs();
    await named(mine, "PATCH", "/named", { id: "ib1", state: "x" });
    expect(await theirs()).toEqual(before);
    // Another name, one too many, none, and what is no value
    for (const owner of [
      { bookId: "a" },
      { tenantId: "a", bookId: 1 },
      {},
      { tenantId: "" },
      { tenantId: { $ne: "a" } },
      { tenantId: null },
    ]) {
      const res = await named(owner, "GET", "/named/query");
      expect([res.status, res.body.code], JSON.stringify(owner)).toEqual([500, "OWNER_INVALID"]);
    }
  });

  it("answers for a row of somebody else exactly as for a missing one", async () => {
    expect((await a("GET", "/invoices/one/ia1")).status).toBe(200);
    for (const route of ["/invoices/one/ID", "/invoices/meta/actions/ID", "/invoices/one?id=ID"]) {
      const their = await a("GET", route.replace("ID", "ib1"));
      const missing = await a("GET", route.replace("ID", "nope"));
      expect(JSON.stringify(their.body)).not.toContain("1000");
      expect([their.status, their.body]).toEqual([missing.status, missing.body]);
    }
  });

  it("keeps requests of two owners at the same moment apart", async () => {
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        (i % 2 ? b : a)(
          "GET",
          "/invoices/query?$with=customer($with=invoices),lines&$actions=true",
        ),
      ),
    );
    for (const [i, { body }] of answers.entries()) {
      const mine = i % 2 ? "b" : "a";
      expect(ids(body)).toEqual([`i${mine}1`, `i${mine}2`]);
      expect(JSON.stringify(body)).not.toContain(`"tenantId":"${i % 2 ? "a" : "b"}"`);
    }
  });

  it("holds against a filter of the client and a hook of the controller", async () => {
    expect((await a("GET", "/invoices/query?tenantId=b")).body).toEqual([]);
    expect(ids((await a("GET", "/customers/query?name=Ann")).body)).toEqual(["ca1"]);
    expect((await a("GET", "/customers/one/cb1")).status).toBe(404);
    expect((await a("GET", "/invoices/query?customer=$some(name=Bea)")).body).toEqual([]);
  });

  it("takes the owner from the route, or an object for several fields", async () => {
    expect(ids((await a("GET", "/tenants/b/invoices/query")).body)).toEqual(["ib1", "ib2"]);
    expect(ids((await a("GET", "/books/query")).body)).toEqual(["k1"]);
  });

  it("refuses a request without an owner", async () => {
    expect((await send("GET", "/invoices/query")).status).toBe(401);
    const empty = await as("")("GET", "/invoices/query");
    expect([empty.status, empty.body.message]).toEqual([500, "The owner of the data is not valid"]);
    expect(JSON.stringify(empty.body)).not.toContain("tenantId");
  });
});

describe("rowOwner() — writes", () => {
  it("fills the owner in and refuses another one", async () => {
    const row = { number: 7, state: "new", amount: 1 };
    const made = await a("POST", "/invoices", { ...row, id: "ia7" });
    expect(made.status).toBe(201);
    expect((await stored("ia7")).tenantId).toBe("a");
    const other = await a("POST", "/invoices", { ...row, id: "x", number: 8, tenantId: "b" });
    expect(other.status).toBe(400);
    expect(other.body.errors[0]).toMatchObject({ path: "tenantId", code: "OWNER_MISMATCH" });
  });

  it("changes and removes nothing of somebody else", async () => {
    const before = await theirs();
    const row = { number: 9, state: "x", amount: 1 };
    for (const [method, path, body] of [
      ["PATCH", "/invoices", { id: "ID", amount: 1 }],
      ["PATCH", "/invoices", { id: "ID", amount: 1, version: 0 }],
      ["PATCH", "/invoices", { id: "ID", amount: 1, version: 5 }],
      ["PUT", "/invoices", { ...row, id: "ID" }],
      ["DELETE", "/invoices/ID", undefined],
      ["POST", "/invoices/actions/pay", { ids: { id: "ID" } }],
      ["PATCH", "/rows", { id: "ID", amount: 1 }],
      ["DELETE", "/rows/ID", undefined],
    ] as const) {
      const ask = (id: string) =>
        a(
          method,
          path.replace("ID", id),
          body && JSON.parse(JSON.stringify(body).replace("ID", id)),
        );
      const [their, missing] = [await ask("ib1"), await ask("nope")];
      expect([their.status, their.body], `${method} ${path}`).toEqual([
        missing.status,
        missing.body,
      ]);
      const found = their.status === 200 ? their.body.matchedCount : 0;
      expect(found, `${method} ${path}`).toBe(0);
    }
    await a("PATCH", "/invoices", [
      { id: "ib1", amount: 1 },
      { id: "ia1", amount: 77 },
    ]);
    expect(await theirs()).toEqual(before);
    expect((await stored("ia1")).amount).toBe(77);
    expect((await a("DELETE", "/customers/ca2")).status).toBe(200);
  });

  it("writes a view's table for the same owner", async () => {
    expect((await a("PATCH", "/rows", { id: "ia1", amount: 5 })).status).toBe(200);
    expect((await stored("ia1")).amount).toBe(5);
    expect(ids((await b("GET", "/rows/query")).body)).toEqual(["ib1", "ib2"]);
  });

  it("gives actions of every kind the owner's rows", async () => {
    const before = await theirs();
    expect((await a("POST", "/invoices/actions/pay", { ids: { id: "ia1" } })).status).toBe(201);
    expect((await stored("ia1")).state).toBe("paid");
    const mark = await a("POST", "/invoices/actions/mark", { ids: [{ id: "ia1" }, { id: "ib1" }] });
    expect(mark.body.marked).toEqual(["ia1"]);
    const byQuery = await a("POST", "/invoices/actions/mark", { query: { q: "" } });
    expect(byQuery.body.marked.sort()).toEqual(["ia1", "ia2"]);
    const sweep = await a("POST", "/invoices/actions/sweep", { query: { q: "state=marked" } });
    expect(sweep.body).toMatchObject({ matched: 2, processed: 2 });
    expect((await a("POST", "/invoices/actions/close-year")).body.matchedCount).toBe(2);
    expect(await theirs()).toEqual(before);
  });

  it("lists and runs actions a view takes from its source for the same owner", async () => {
    const before = await theirs();
    const { body } = await a("GET", "/open/query?$actions=true");
    expect(body.map((row: any) => [row.id, row.$actions.sort()])).toEqual([
      ["ia1", ["mark", "pay"]],
    ]);
    expect((await a("GET", "/open/meta")).body.actions.map((x: any) => x.name).sort()).toEqual([
      "mark",
      "pay",
    ]);
    const run = await a("POST", "/open/delegated-actions/mark", { query: { q: "" } });
    expect(run.body).toMatchObject({ matched: 1, processed: 1 });
    expect(await theirs()).toEqual(before);
  });
});

describe("rowOwner() — /meta", () => {
  it("says that the server fills the owner in", async () => {
    const mine = (await a("GET", "/invoices/meta")).body;
    expect(mine.fields.tenantId.readOnly).toBe(true);
    expect(mine.type.metadata["db.table.ownedBy"]).toEqual(["tenantId"]);
    const all = (await a("GET", "/ops/invoices/meta")).body;
    expect(all.fields.tenantId.readOnly).toBeUndefined();
    // … so the client asks for it only where the server does not
    const validate = (readOnly?: true) =>
      new ClientValidator(fx.OwTag, {
        metaFields: { tenantId: { sortable: true, filterable: true, readOnly } },
      }).validate({ label: "x" }, "insert");
    validate(true);
    expect(() => validate()).toThrow(
      expect.objectContaining({ errors: [expect.objectContaining({ path: "tenantId" })] }),
    );
  });
});

describe("rowOwner() — on purpose for all, and without", () => {
  it("serves all rows with ALL_OWNERS", async () => {
    expect(ids((await a("GET", "/ops/invoices/query")).body)).toEqual(["ia1", "ia2", "ib1", "ib2"]);
    expect((await a("GET", "/ops/loose/query?$count=true")).body).toBe(4);
    expect((await a("PATCH", "/ops/invoices", { id: "ib1", amount: 3 })).status).toBe(200);
    const other = await a("POST", "/ops/invoices", { id: "z", number: 9, state: "s", amount: 1 });
    expect(other.status).toBe(400);
  });

  it("decides on a table without an owner whose related rows it leads to", async () => {
    const { body } = await a("GET", "/tenants/query?$with=invoices&$sort=id");
    expect(body.map((row: any) => [row.id, ids(row.invoices)])).toEqual([
      ["a", ["ia1", "ia2"]],
      ["b", []],
    ]);
    expect((await a("GET", "/bare-tenants/query")).body).toHaveLength(2);
    const refused = await a("GET", "/bare-tenants/query?$with=invoices");
    expect([refused.status, refused.body.message]).toEqual([500, NEUTRAL]);
  });

  it("refuses a view that cannot tell owners apart", async () => {
    const refused = await a("GET", "/amounts/query");
    expect([refused.status, refused.body.message]).toEqual([500, NEUTRAL]);
  });

  it("does not start without it", async () => {
    @TableController(space.getTable(fx.OwInvoice) as never, "none")
    @Inherit()
    class Forgotten extends AsDbController {}
    await expect(bootHttp(Forgotten)).rejects.toThrow(
      /Forgotten: the rows of "ow_invoices" belong to owners \(@db\.table\.ownedBy 'tenantId'\) — implement rowOwner\(\)/,
    );
    @ReadableController(space.getView(fx.OwAmounts) as never, "none2")
    @Inherit()
    class ForgottenView extends AsDbReadableController {}
    await expect(bootHttp(ForgottenView)).rejects.toThrow(/cannot tell them apart.*ALL_OWNERS/);
  });
});
