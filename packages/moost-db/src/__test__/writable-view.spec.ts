/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import type { DbSpace, FilterExpr, TDbRemoveGuardContext, TMetaResponse } from "@atscript/db";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import { SchemaSync } from "@atscript/db/sync";
import { clearGlobalWooks, getMoostInfact } from "moost";

import { AsDbController } from "../as-db.controller";
import { AsDbReadableController, type TDbComputeHostContext } from "../as-db-readable.controller";
import { clearDbSpaces, provideDbSpace } from "../db-space-registry";
import { TableController } from "../decorators";
import { bootHttp, createMockApp, prepareFixtures, type THttpSend } from "./test-utils";

/**
 * A table's read model (since 0.1.205): `@TableController(TicketRow)` +
 * `AsDbController` over a `@db.view.writable` view that `extends` its table
 * reads through the view (join columns, `@db.compute`, `@db.compute.host`)
 * and writes to the table — one URL, one `/meta`. Real views on in-process
 * SQLite.
 */

let WvUser: any;
let WvTicket: any;
let WvComment: any;
let WvTicketRow: any;
let WvPlainRows: any;
let WvByTitle: any;

beforeAll(async () => {
  await prepareFixtures();
  ({ WvUser, WvTicket, WvComment, WvTicketRow, WvPlainRows, WvByTitle } =
    await import("./fixtures/writable-view.as"));
});

const spaces: DbSpace[] = [];
afterAll(async () => {
  for (const space of spaces) await space.close();
});

async function seededSpace(): Promise<DbSpace> {
  const space = createSqlite(":memory:");
  spaces.push(space);
  const sync = await new SchemaSync(space).run([WvUser, WvTicket, WvComment, WvTicketRow], {
    force: true,
  });
  expect(sync.status).toBe("synced");
  await space.getTable(WvUser).insertMany([
    { id: 1, name: "Ann" },
    { id: 2, name: "Bob" },
  ] as never);
  await space.getTable(WvTicket).insertMany([
    { code: "T-1", title: "Printer", ownerId: 1, estimate: 5, spent: 2 },
    { code: "T-2", title: "Wifi", estimate: 3 },
  ] as never);
  await space.getTable(WvComment).insertMany([{ ticketId: 1, body: "jammed" }] as never);
  return space;
}

interface TBooted {
  send: THttpSend;
  space: DbSpace;
}

let SEQ = 0;

/**
 * Boots the combined controller at `/tickets<n>` (and a plain table
 * controller for comments, plus `extra` controllers) over a fresh space.
 * `overlay` is the row overlay `transformFilter` ANDs into every read — and
 * the scope of every delete.
 */
async function boot(
  opts: { overlay?: FilterExpr; extra?: (n: number) => Function[] } = {},
): Promise<TBooted & { tickets: string; comments: string }> {
  clearGlobalWooks();
  getMoostInfact()._cleanup();
  clearDbSpaces();
  const space = await seededSpace();
  provideDbSpace(space);
  const n = ++SEQ;

  @TableController(WvTicketRow, `tickets${n}`)
  class Tickets extends AsDbController {
    protected override returnRepresentation(): boolean {
      return true;
    }

    protected override computeHost(rows: Record<string, unknown>[], ctx: TDbComputeHostContext) {
      for (const row of rows) if (ctx.fields.has("unread")) row.unread = Number(row.id) * 10;
    }

    protected override transformFilter(filter: FilterExpr): FilterExpr {
      return opts.overlay ? ({ $and: [filter, opts.overlay] } as FilterExpr) : filter;
    }
  }

  @TableController(WvComment, `comments${n}`)
  class Comments extends AsDbController {}

  const send = await bootHttp(Tickets, Comments, ...(opts.extra?.(n) ?? []));
  return { send, space, tickets: `/tickets${n}`, comments: `/comments${n}` };
}

const propsOf = (meta: TMetaResponse) =>
  (meta.type.type as unknown as { props: Record<string, any> }).props;
const ids = (rows: Array<Record<string, unknown>>) => rows.map((r) => r.id);

describe("binding a writable view to AsDbController", () => {
  it("a @db.view.writable view binds, and .table is its entry table — writes go to the table", async () => {
    const space = await seededSpace();
    class Ctrl extends AsDbController {
      protected override computeHost() {}
    }
    const ctrl = new Ctrl(createMockApp(), space.getView(WvTicketRow) as never);
    expect((ctrl as unknown as { table: unknown }).table).toBe(space.getTable(WvTicket));
  });

  it("an unmarked view is a boot error naming the read-only controller and the marker — it has no table to write to", () => {
    const space = createSqlite(":memory:");
    spaces.push(space);
    expect(() => new AsDbController(createMockApp(), space.getView(WvPlainRows) as never)).toThrow(
      /"wv_plain_rows" is a view — AsDbController writes.*AsDbReadableController \(@ReadableController \/ @ViewController\).*@db\.view\.writable/,
    );
    // the read-only controller still serves it
    expect(
      () => new AsDbReadableController(createMockApp(), space.getView(WvPlainRows) as never),
    ).not.toThrow();
  });

  it("a writable view whose rows are not 1:1 with its table's is refused by the space, so it never boots", () => {
    const space = createSqlite(":memory:");
    spaces.push(space);
    expect(() => new AsDbController(createMockApp(), space.getView(WvByTitle) as never)).toThrow(
      'View "wv_by_title" cannot be its table\'s read model (@db.view.writable): the join on "wv_users" may match several rows',
    );
  });

  it("the boot check runs the refusal itself — a view built past the space's getView still never boots", () => {
    const space = createSqlite(":memory:");
    spaces.push(space);
    const view = (
      space as unknown as { _getViewUnchecked(type: unknown): unknown }
    )._getViewUnchecked(WvByTitle);
    expect(() => new AsDbController(createMockApp(), view as never)).toThrow(
      '[moost-db] AsDbController: View "wv_by_title" cannot be its table\'s read model (@db.view.writable): the join on "wv_users" may match several rows',
    );
  });
});

describe("reads go to the view", () => {
  it("rows carry the join column, the @db.compute field and the host-filled field", async () => {
    const { send, tickets } = await boot();
    const { status, body } = await send("GET", `${tickets}/query?$sort=id`);
    expect(status).toBe(200);
    expect(body).toEqual([
      expect.objectContaining({ id: 1, ownerName: "Ann", remaining: 3, unread: 10 }),
      expect.objectContaining({ id: 2, ownerName: null, remaining: 3, unread: 20 }),
    ]);
  });

  it("view-only columns filter and sort — the view serves them as its own", async () => {
    const { send, tickets } = await boot();
    const { body } = await send("GET", `${tickets}/query?ownerName=Ann&$sort=-remaining`);
    expect(ids(body)).toEqual([1]);
  });

  it("/one?code= resolves through the table's unique key — the view's identity is its table's", async () => {
    const { send, tickets } = await boot();
    const { status, body } = await send("GET", `${tickets}/one?code=T-2`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ id: 2, code: "T-2", remaining: 3, unread: 20 });
  });

  it("$with loads the relations the view inherits from its table (resolved under the table)", async () => {
    const { send, tickets } = await boot();
    const { status, body } = await send("GET", `${tickets}/query?$sort=id&$with=owner,comments`);
    expect(status).toBe(200);
    expect(body[0].owner).toEqual({ id: 1, name: "Ann" });
    expect(body[0].comments).toEqual([expect.objectContaining({ ticketId: 1, body: "jammed" })]);
    expect(body[1].comments).toEqual([]);
  });

  it("$some / $none filter by the inherited relations", async () => {
    const { send, tickets } = await boot();
    expect(ids((await send("GET", `${tickets}/query?comments=$some(body=jammed)`)).body)).toEqual([
      1,
    ]);
    expect(ids((await send("GET", `${tickets}/query?comments=$none(body=jammed)`)).body)).toEqual([
      2,
    ]);
  });
});

describe("writes go to the table", () => {
  it("insert drops the view's read-only keys silently and stores the table row", async () => {
    const { send, tickets, space } = await boot();
    const res = await send("POST", tickets, {
      code: "T-3",
      title: "Mouse",
      ownerId: 2,
      estimate: 4,
      ownerName: "ignored",
      remaining: 99,
      unread: 7,
    });
    expect(res.status).toBe(201);
    const stored = await space.getTable(WvTicket).findById(res.body.insertedId);
    expect(stored).toMatchObject({ code: "T-3", title: "Mouse", ownerId: 2, spent: 0 });
    const row = (await send("GET", `${tickets}/one/${res.body.insertedId}`)).body;
    expect(row).toMatchObject({ ownerName: "Bob", remaining: 4 });
  });

  it("an unknown key still fails the table's strict validator — only the view's own fields are dropped", async () => {
    const { send, tickets } = await boot();
    const res = await send("POST", tickets, { code: "T-3", title: "Mouse", estimate: 1, nope: 1 });
    expect(res.status).toBe(400);
    expect(res.body.errors?.[0]?.path).toBe("nope");
  });

  it("insert read-back answers the view row, host field filled", async () => {
    const { send, tickets } = await boot();
    const res = await send(
      "POST",
      tickets,
      { code: "T-3", title: "Mouse", ownerId: 2, estimate: 4 },
      { prefer: "return=representation" },
    );
    expect(res.status).toBe(201);
    expect(res.body.row).toMatchObject({
      id: res.body.insertedId,
      ownerName: "Bob",
      remaining: 4,
      unread: res.body.insertedId * 10,
    });
  });

  it("update and replace write the table; a full view row read back writes back as-is", async () => {
    const { send, tickets, space } = await boot();
    const patched = await send("PATCH", tickets, { id: 1, title: "Printer jam", ownerName: "x" });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ matchedCount: 1 });
    const row = (await send("GET", `${tickets}/one/1`)).body;
    expect(row).toMatchObject({ title: "Printer jam", ownerName: "Ann" });

    const replaced = await send("PUT", tickets, { ...row, title: "Printer fixed", spent: 5 });
    expect(replaced.status).toBe(200);
    const stored = await space.getTable(WvTicket).findById(1);
    expect(stored).toMatchObject({ title: "Printer fixed", spent: 5, ownerId: 1 });
    expect((await send("GET", `${tickets}/one/1`)).body.remaining).toBe(0);
  });

  it("bulk writes drop the read-only keys of every item", async () => {
    const { send, tickets, space } = await boot();
    const res = await send("PATCH", tickets, [
      { id: 1, title: "a", remaining: 0 },
      { id: 2, title: "b", ownerName: "x", unread: 1 },
    ]);
    expect(res.status).toBe(200);
    const rows = await space.getTable(WvTicket).findMany({ filter: {}, controls: {} } as never);
    expect((rows as Array<Record<string, unknown>>).map((r) => r.title)).toEqual(["a", "b"]);
  });

  it("OCC: a stale version (the table's versionColumn) answers 409, the current one writes", async () => {
    const { send, tickets } = await boot();
    const { version } = (await send("GET", `${tickets}/one/1`)).body;
    const stale = await send("PATCH", tickets, { id: 1, title: "x", version: version + 5 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "VERSION_MISMATCH", currentVersion: version });
    const fresh = await send("PATCH", tickets, { id: 1, title: "x", version });
    expect(fresh.status).toBe(200);
    expect((await send("GET", `${tickets}/one/1`)).body.version).toBe(version + 1);
    // the raw SDK form names the table's version column
    const raw = await send("PATCH", tickets, { id: 1, title: "y", $cas: { version } });
    expect(raw.status).toBe(409);
    const ok = await send("PATCH", tickets, { id: 1, title: "y", $cas: { version: version + 1 } });
    expect(ok.status).toBe(200);
  });

  it("delete by id and by the table's unique key remove the table row", async () => {
    const { send, tickets, space } = await boot();
    await space.getTable(WvTicket).insertOne({ code: "T-3", title: "Mouse", estimate: 1 } as never);
    expect((await send("DELETE", `${tickets}/2`)).status).toBe(200);
    expect((await send("DELETE", `${tickets}?code=T-3`)).status).toBe(200);
    const left = await space.getTable(WvTicket).findMany({ filter: {} } as never);
    expect(ids(left as Array<Record<string, unknown>>)).toEqual([1]);
    // the table's own rules hold: ticket 1 still has a comment (FK restrict)
    expect((await send("DELETE", `${tickets}/1`)).status).toBe(409);
  });

  it("a delete is scoped by the row overlay, evaluated on the table: an out-of-scope row is a 404", async () => {
    const { send, tickets, space } = await boot({ overlay: { ownerId: 2 } as FilterExpr });
    await space.getTable(WvTicket).insertOne({
      code: "T-3",
      title: "Mouse",
      ownerId: 2,
      estimate: 1,
    } as never);
    expect(ids((await send("GET", `${tickets}/query`)).body)).toEqual([3]);
    expect((await send("DELETE", `${tickets}/2`)).status).toBe(404);
    expect(await space.getTable(WvTicket).findById(2)).not.toBeNull();
    expect((await send("DELETE", `${tickets}/3`)).status).toBe(200);
    expect(await space.getTable(WvTicket).findById(3)).toBeNull();
  });

  it("an overlay on a view-own field (a join column) scopes a delete through the view: an in-scope row deletes, an out-of-scope row is a 404", async () => {
    const { send, tickets, space } = await boot({ overlay: { ownerName: "Ann" } as FilterExpr });
    const table = space.getTable(WvTicket);
    await table.insertMany([
      { code: "T-3", title: "Mouse", ownerId: 1, estimate: 1 },
      { code: "T-4", title: "Desk", ownerId: 1, estimate: 1 },
    ] as never);
    // ticket 2 has no owner: out of scope, by id (several identifications) and by unique key
    expect((await send("DELETE", `${tickets}/2`)).status).toBe(404);
    expect((await send("DELETE", `${tickets}?code=T-2`)).status).toBe(404);
    expect(await table.findById(2)).not.toBeNull();
    expect((await send("DELETE", `${tickets}/3`)).status).toBe(200);
    expect((await send("DELETE", `${tickets}?code=T-4`)).status).toBe(200);
    const left = await table.findMany({ filter: {} } as never);
    expect(ids(left as Array<Record<string, unknown>>)).toEqual([1, 2]);
  });

  it("the delete guard still runs on that path — with the id the request resolved and the table row", async () => {
    const seen: unknown[] = [];
    const { send, space } = await boot({
      extra: (n) => {
        @TableController(WvTicketRow, `guarded${n}`)
        class Guarded extends AsDbController {
          protected override computeHost() {}
          protected override transformFilter(filter: FilterExpr): FilterExpr {
            return { $and: [filter, { ownerName: "Ann" }] } as FilterExpr;
          }
          protected override async guardRemove(ctx: TDbRemoveGuardContext) {
            const row = (await ctx.current()) as Record<string, unknown> | null;
            seen.push([ctx.id, row?.code]);
            if (row?.title === "Keep") throw new Error("kept");
          }
        }
        return [Guarded];
      },
    });
    const guarded = `/guarded${SEQ}`;
    const table = space.getTable(WvTicket);
    await table.insertMany([
      { code: "T-3", title: "Mouse", ownerId: 1, estimate: 1 },
      { code: "T-4", title: "Keep", ownerId: 1, estimate: 1 },
    ] as never);
    expect((await send("DELETE", `${guarded}?code=T-3`)).status).toBe(200);
    expect((await send("DELETE", `${guarded}/4`)).status).toBe(500);
    expect(await table.findById(4)).not.toBeNull();
    // an out-of-scope row is a 404 before the guard
    expect((await send("DELETE", `${guarded}/2`)).status).toBe(404);
    expect(seen).toEqual([
      [{ code: "T-3" }, "T-3"],
      ["4", "T-4"],
    ]);
  });
});

describe("/meta serves one type: the view", () => {
  it("inherited fields are the table's props, with the table's metadata", async () => {
    const { send, tickets } = await boot();
    const props = propsOf((await send("GET", `${tickets}/meta`)).body);
    expect(props.id.metadata["db.default.increment"]).toBe(true);
    expect(props.version.metadata["db.column.version"]).toBe(true);
    expect(props.ownerId.metadata["db.rel.FK"]).toBe(true);
    expect(props.ownerId.metadata["meta.label"]).toBe("Owner");
    for (const name of ["id", "code", "title", "ownerId", "version"]) {
      expect(props[name].metadata["meta.readonly"]).toBeUndefined();
    }
  });

  // Why: the write model is served once, as `fields[p].readOnly` (since 0.1.209) — the served
  // type keeps the declared metadata only (no injected `@meta.readonly`).
  it("the view's own fields are readOnly in fields, and the served type carries no injected @meta.readonly", async () => {
    const { send, tickets } = await boot();
    const meta = (await send("GET", `${tickets}/meta`)).body as TMetaResponse;
    const props = propsOf(meta);
    expect(props.ownerName.metadata["meta.label"]).toBe("Owner name");
    expect(props.remaining.metadata["db.compute"]).toBe(true);
    expect(props.unread.metadata["db.compute.host"]).toEqual(["id"]);
    for (const name of ["ownerName", "remaining", "unread"]) {
      expect(props[name].metadata["meta.readonly"]).toBeUndefined();
      expect(meta.fields[name]?.readOnly, name).toBe(true);
    }
    // the table's own (inherited) fields stay writable
    for (const name of ["id", "code", "title", "ownerId", "version"]) {
      expect(meta.fields[name]?.readOnly, name).toBeUndefined();
    }
  });

  it("crud lists the writes, identity and versionColumn are the table's, relations are present", async () => {
    const { send, tickets } = await boot();
    const meta = (await send("GET", `${tickets}/meta`)).body as TMetaResponse;
    expect(Object.keys(meta.crud)).toEqual(
      expect.arrayContaining(["query", "one", "insert", "update", "replace", "remove"]),
    );
    expect(meta.primaryKeys).toEqual(["id"]);
    expect(meta.preferredId).toEqual(["id"]);
    expect(meta.versionColumn).toBe("version");
    expect(meta.relations.map((r) => r.name).toSorted()).toEqual(["comments", "owner"]);
    expect(meta.fields.unread).toEqual({
      sortable: false,
      filterable: false,
      hostComputed: true,
      readOnly: true,
    });
    expect(meta.fields.remaining).toMatchObject({
      computed: true,
      filterable: true,
      readOnly: true,
    });
  });
});

describe("value help into the table", () => {
  it("an FK into the table publishes the combined controller's route", async () => {
    const { send, comments, tickets } = await boot();
    const meta = (await send("GET", `${comments}/meta`)).body;
    expect(propsOf(meta).ticketId.ref.type.metadata["db.http.path"]).toBe(tickets);
  });

  it("a controller serving the table itself wins over the read model — no ambiguity", async () => {
    const { send, comments } = await boot({
      extra: (n) => {
        @TableController(WvTicket, `raw-tickets${n}`)
        class RawTickets extends AsDbController {}
        return [RawTickets];
      },
    });
    const meta = (await send("GET", `${comments}/meta`)).body;
    expect(propsOf(meta).ticketId.ref.type.metadata["db.http.path"]).toBe(`/raw-tickets${SEQ}`);
  });
});
