/* eslint-disable @typescript-eslint/no-extraneous-class -- decorated test containers */
import { describe, it, expect, beforeAll, vi } from "vite-plus/test";
import type { TMetaResponse } from "@atscript/db";
import { createAdapter } from "@atscript/db-memory";
import { HttpError, Post } from "@moostjs/event-http";
import { Controller, Inherit, getMoostInfact, useControllerContext } from "moost";

import { AsDbController } from "../as-db.controller";
import {
  AsDbReadableController,
  type TDbComputeHostContext,
  type TDbDecorateContext,
} from "../as-db-readable.controller";
import { ReadableController, TableController } from "../decorators";
import { bootHttp, createMockApp, prepareFixtures } from "./test-utils";
import type { HfTicketRow as THfTicketRow } from "./fixtures/host-fields.as";

/**
 * `@db.compute.host` view fields over HTTP (since 0.1.205): the bound view
 * declares them in `.as`, the controller fills them in `computeHost` —
 * required, planned with core `planHostSelect`, served only while every input
 * is visible, selectable only.
 */

let HfTicket: any;
let HfTicketRow: any;
let HfTicketModel: any;
let HfStatusRow: any;

type TRow = THfTicketRow;

const TICKETS = [
  { id: 1, title: "one", ownerId: 10, status: "open", secret: "s1" },
  { id: 2, title: "two", ownerId: 11, status: "open", secret: "s2" },
];

interface TOpts {
  /** `hasField` hides these paths. */
  hide?: string[];
  /** `transformProjection` removes these paths from an inclusion list. */
  strip?: string[];
  /** `transformProjection` returns this projection instead (a permission layer's field list). */
  project?: Record<string, 1>;
  /** `transformProjection` pushes these paths into the inclusion list it was given and returns it. */
  push?: string[];
  /** `decorateRows` stamps `$badge`, recording the host fields it saw. */
  badge?: boolean;
}

interface TCall {
  rows: Array<Record<string, unknown>>;
  fields: string[];
  ctx: TDbComputeHostContext<TRow>;
}

async function bind(opts: TOpts = {}) {
  const space = createAdapter();
  await space.getTable(HfTicket).insertMany(structuredClone(TICKETS) as never);
  const view = space.getView(HfTicketRow);
  const calls: TCall[] = [];
  const decorated: Array<Record<string, unknown>> = [];

  class Ctrl extends AsDbReadableController<typeof THfTicketRow> {
    protected override hasField(path: string): boolean {
      return !(opts.hide ?? []).includes(path) && super.hasField(path);
    }

    protected override transformProjection(projection?: any): any {
      if (opts.project) return opts.project;
      if (opts.push && Array.isArray(projection)) {
        projection.push(...opts.push);
        return projection;
      }
      if (!opts.strip || projection === undefined) return projection;
      if (Array.isArray(projection)) {
        return projection.filter((p: string) => !opts.strip!.includes(p));
      }
      return Object.fromEntries(
        Object.entries(projection).filter(([p]) => !opts.strip!.includes(p)),
      );
    }

    protected override computeHost(rows: Partial<TRow>[], ctx: TDbComputeHostContext<TRow>) {
      calls.push({ rows: rows.map((r) => ({ ...r })), fields: [...ctx.fields], ctx });
      for (const row of rows) {
        if (ctx.fields.has("unreadCount")) row.unreadCount = Number(row.id) * 10;
        if (ctx.fields.has("ownerName")) row.ownerName = `owner-${String(row.ownerId)}`;
        // a host field outside ctx.fields: must be removed afterwards
        else row.ownerName = "leak";
      }
    }

    protected override decorateRows(rows: Record<string, unknown>[], _ctx: TDbDecorateContext) {
      if (!opts.badge) return;
      for (const row of rows) {
        decorated.push({ ...row });
        row.$badge = "b";
      }
    }
  }
  const controller = new Ctrl(createMockApp(), view as any);
  const findMany = vi.spyOn(view, "findMany");
  const selects = () =>
    findMany.mock.calls.map(
      (c) => (c[0] as { controls?: { $select?: unknown } }).controls?.$select,
    );
  return { controller, view, calls, decorated, selects };
}

const row = (rows: unknown, i = 0) => (rows as Array<Record<string, unknown>>)[i];
const bad = (res: unknown): HttpError => {
  expect(res).toBeInstanceOf(HttpError);
  return res as HttpError;
};
const messageOf = (res: unknown): string =>
  ((bad(res).body as any).errors?.[0]?.message ?? (bad(res).body as any).message) as string;
const propsOf = (meta: TMetaResponse) =>
  (meta.type.type as unknown as { props: Record<string, { metadata?: Record<string, unknown> }> })
    .props;

beforeAll(async () => {
  await prepareFixtures();
  ({ HfTicket, HfTicketRow, HfTicketModel, HfStatusRow } =
    await import("./fixtures/host-fields.as"));
});

describe("computeHost — boot", () => {
  it("a view with host fields and no computeHost fails to construct — nothing would ever fill them", () => {
    const view = createAdapter().getView(HfTicketRow);
    class NoHook extends AsDbReadableController {}
    expect(() => new NoHook(createMockApp(), view as any)).toThrow(
      /\[moost-db\] NoHook: "hf_ticket_rows" declares @db\.compute\.host fields \(unreadCount, ownerName\) — implement computeHost\(rows, ctx\)/,
    );
  });

  it("a readable without host fields needs no computeHost", () => {
    const table = createAdapter().getTable(HfTicket);
    expect(() => new AsDbController(createMockApp(), table as any)).not.toThrow();
  });
});

describe("computeHost — /meta", () => {
  it("lists host fields in fields as selectable-only with hostComputed — a UI shows the column, never a sort or filter", async () => {
    const { controller } = await bind();
    const meta = (await controller.meta()) as TMetaResponse;
    // (readOnly since 0.1.209: a host-computed field is no part of the write model)
    expect(meta.fields.unreadCount).toEqual({
      sortable: false,
      filterable: false,
      hostComputed: true,
      readOnly: true,
    });
    expect(meta.fields.ownerName).toEqual({
      sortable: false,
      filterable: false,
      hostComputed: true,
      readOnly: true,
    });
    expect(meta.fields.ownerId).not.toHaveProperty("hostComputed");
  });

  it("serves the field definitions in type with the input lists — no separate decorations envelope", async () => {
    const { controller } = await bind();
    const meta = (await controller.meta()) as TMetaResponse & { decorations?: unknown };
    const props = propsOf(meta);
    expect(props.ownerName.metadata).toMatchObject({
      "meta.label": "Owner",
      "db.compute.host": ["ownerId"],
    });
    expect(props.unreadCount.metadata?.["db.compute.host"]).toEqual([]);
    expect(meta.decorations).toBeUndefined();
  });

  it("a hidden input drops the host field from fields AND type — the served input list never names a hidden field", async () => {
    const { controller } = await bind({ hide: ["ownerId"] });
    const meta = (await controller.meta()) as TMetaResponse;
    expect(meta.fields.ownerName).toBeUndefined();
    expect(propsOf(meta).ownerName).toBeUndefined();
    // the input-free field stays
    expect(meta.fields.unreadCount?.hostComputed).toBe(true);
    expect(propsOf(meta).unreadCount).toBeDefined();
  });

  it("a hidden host field itself is pruned the same way", async () => {
    const { controller } = await bind({ hide: ["unreadCount"] });
    const meta = (await controller.meta()) as TMetaResponse;
    expect(meta.fields.unreadCount).toBeUndefined();
    expect(propsOf(meta).unreadCount).toBeUndefined();
    expect(meta.fields.ownerName?.hostComputed).toBe(true);
  });
});

describe("computeHost — reads", () => {
  it("gets exactly the served set: the host fields the client named, nothing else survives", async () => {
    const { controller, calls } = await bind();
    const rows = await controller.query("?$select=title,unreadCount");
    expect(calls).toHaveLength(1);
    expect(calls[0].fields).toEqual(["unreadCount"]);
    expect(calls[0].ctx.endpoint).toBe("query");
    // the hook wrote `ownerName: "leak"` outside ctx.fields — removed
    expect(row(rows)).toEqual({ id: 1, title: "one", unreadCount: 10 });
  });

  it("auto-selects the inputs for the hook and strips them — the client gets what it selected", async () => {
    const { controller, calls, selects } = await bind();
    const rows = await controller.query("?$select=ownerName");
    expect(selects().at(-1)).toEqual(expect.arrayContaining(["ownerId", "id"]));
    // no host field reaches the db
    expect(selects().at(-1)).not.toContain("ownerName");
    expect(calls[0].rows[0].ownerId).toBe(10);
    expect(row(rows)).toEqual({ id: 1, ownerName: "owner-10" });
    // an input-free field reads the preferred id alone
    const plain = await controller.query("?$select=unreadCount");
    expect(selects().at(-1)).toEqual(["id"]);
    expect(row(plain)).toEqual({ id: 1, unreadCount: 10 });
  });

  it("an input the client selected itself stays in the row", async () => {
    const { controller } = await bind();
    const rows = await controller.query("?$select=ownerName,ownerId");
    expect(row(rows)).toEqual({ id: 1, ownerId: 10, ownerName: "owner-10" });
  });

  it("no $select: every visible host field is served", async () => {
    const { controller, calls } = await bind();
    const rows = await controller.query("?$sort=id");
    expect(row(rows)).toMatchObject({ id: 1, ownerId: 10, unreadCount: 10, ownerName: "owner-10" });
    expect(row(rows)).not.toHaveProperty("secret");
    expect(calls[0].fields).toEqual(["unreadCount", "ownerName"]);
  });

  it("an exclusion: the excluded host field goes; an excluded input is read for the hook and stripped", async () => {
    const { controller, calls } = await bind();
    const rows = await controller.query("?$select=-unreadCount");
    expect(calls[0].fields).toEqual(["ownerName"]);
    expect(row(rows)).not.toHaveProperty("unreadCount");
    expect(row(rows).ownerName).toBe("owner-10");
    const noInput = await controller.query("?$select=-ownerId");
    expect(row(noInput).ownerName).toBe("owner-10");
    expect(row(noInput)).not.toHaveProperty("ownerId");
  });

  it("a hidden input hides the host field in rows: dropped silently without $select, unknown when named", async () => {
    const { controller, calls } = await bind({ hide: ["ownerId"] });
    const rows = await controller.query("?$sort=id");
    expect(calls[0].fields).toEqual(["unreadCount"]);
    expect(row(rows)).not.toHaveProperty("ownerName");
    expect(row(rows).unreadCount).toBe(10);
    for (const url of ["?$select=ownerName", "?$select=-ownerName"]) {
      expect(messageOf(await controller.query(url)), url).toBe('Unknown field "ownerName"');
    }
  });

  it("transformProjection dropping an input drops the host field — it would compute from missing data", async () => {
    const { controller, calls } = await bind({ strip: ["ownerId"] });
    const rows = await controller.query("?$select=title,ownerName,unreadCount");
    expect(calls[0].fields).toEqual(["unreadCount"]);
    expect(row(rows)).toEqual({ id: 1, title: "one", unreadCount: 10 });
  });

  it("a transformProjection naming a host field never sends it to the db — the db would add inputs nothing strips", async () => {
    // a permission layer's field list: `ownerName` allowed, its input `ownerId` hidden
    const { controller, selects } = await bind({
      hide: ["ownerId"],
      project: { id: 1, title: 1, ownerName: 1 },
    });
    const rows = await controller.query("");
    expect(selects().at(-1)).toEqual({ id: 1, title: 1 });
    expect(row(rows)).not.toHaveProperty("ownerId");
    expect(row(rows)).not.toHaveProperty("ownerName");
  });

  it("a transformProjection pushing a host field into the list it was given never sends it to the db either", async () => {
    // the planned select, changed in place: an identity check would let it through
    const { controller, selects } = await bind({ hide: ["ownerId"], push: ["ownerName"] });
    const rows = await controller.query("?$select=title");
    expect(selects().at(-1)).not.toContain("ownerName");
    expect(selects().at(-1)).not.toContain("ownerId");
    expect(row(rows)).toEqual({ id: 1, title: "one" });
  });

  it("a role that may see only a host field of a view without a key is refused, never given the other fields", async () => {
    const space = createAdapter();
    await space.getTable(HfTicket).insertMany(structuredClone(TICKETS) as never);
    class Ctrl extends AsDbReadableController {
      protected override hasField(path: string): boolean {
        return path === "statusText";
      }
      protected override transformProjection(): any {
        return { statusText: 1 };
      }
      protected computeHost(): void {}
    }
    const controller = new Ctrl(createMockApp(), space.getView(HfStatusRow) as any);
    for (const read of [controller.query(""), controller.pages("")]) {
      await expect(read).rejects.toMatchObject({ code: "INVALID_QUERY" });
    }
  });

  it("a host field is never computed from the stand-in that is read for a projection without real fields", async () => {
    const space = createAdapter();
    await space.getTable(HfTicket).insertMany(structuredClone(TICKETS) as never);
    class Ctrl extends AsDbReadableController {
      protected override transformProjection(): any {
        return { note: 1 };
      }
      protected computeHost(rows: any[], ctx: any): void {
        for (const r of rows) {
          if (ctx.fields.has("note")) r.note = "free";
          if (ctx.fields.has("statusText")) r.statusText = `from ${r.status}`;
        }
      }
    }
    const controller = new Ctrl(createMockApp(), space.getView(HfStatusRow) as any);
    for (const url of ["", "?$select=statusText", "?$select=note,statusText"]) {
      expect(JSON.stringify(await controller.query(url)), url).not.toContain("from ");
    }
    expect(row(await controller.query(""))).toEqual({ note: "free" });
  });

  it("is not called when the read serves no host field", async () => {
    const { controller, calls } = await bind();
    const rows = await controller.query("?$select=title");
    expect(calls).toHaveLength(0);
    expect(row(rows)).toEqual({ id: 1, title: "one" });
  });

  it("/pages and /one serve host fields; $count never calls the hook", async () => {
    const { controller, calls } = await bind();
    const page = (await controller.pages("?$select=ownerName&$page=1&$size=5")) as any;
    expect(page.data[0]).toEqual({ id: 1, ownerName: "owner-10" });
    const one = (await controller.getOne("2", "?$select=ownerName")) as any;
    expect(one).toEqual({ id: 2, ownerName: "owner-11" });
    expect(calls.map((c) => c.ctx.endpoint)).toEqual(["pages", "one"]);
    expect(await controller.query("?$select=unreadCount&$count=true")).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it("decorateRows still adds ad-hoc $ keys, after computeHost filled the host fields", async () => {
    const { controller, decorated } = await bind({ badge: true });
    const rows = await controller.query("?$select=ownerName");
    expect(row(rows)).toEqual({ id: 1, ownerName: "owner-10", $badge: "b" });
    expect(decorated[0].ownerName).toBe("owner-10");
  });
});

describe("computeHost — the request gate (FIELD_HOST_COMPUTED)", () => {
  it("filter, $sort and $groupBy on a host field are 400s — the value exists only after the read", async () => {
    const { controller } = await bind();
    for (const [url, op] of [
      ["?unreadCount=1", "filter"],
      ["?$sort=unreadCount", "sort"],
      ["?$groupBy=unreadCount&$select=count(*):n", "groupBy"],
      ["?$groupBy=title&$select=title,unreadCount", "groupedSelect"],
    ] as const) {
      const err = bad(await controller.query(url));
      expect(err.body.statusCode, url).toBe(400);
      expect(messageOf(err), url).toMatch(/Field "unreadCount" is computed by the host/);
      expect(err.body, url).toMatchObject({
        code: "FIELD_HOST_COMPUTED",
        params: { field: "unreadCount", op },
      });
    }
  });

  it("$exists, $having, aggregates and a grouped $select are refused too", async () => {
    const { controller } = await bind();
    const gate = (parsed: object) =>
      (controller as any).checkCapabilities(parsed) as HttpError | undefined;
    for (const parsed of [
      { filter: { unreadCount: { $exists: true } } },
      { controls: { $groupBy: ["title"], $having: { unreadCount: { $gt: 1 } } } },
      { controls: { $groupBy: ["title"], $select: [{ $fn: "sum", $field: "unreadCount" }] } },
      { controls: { $groupBy: ["title"], $select: ["unreadCount"] } },
      { controls: { $select: ["ownerName", { $fn: "count", $field: "*" }] } },
    ]) {
      const err = bad(gate(parsed));
      expect((err.body as any).code, JSON.stringify(parsed)).toBe("FIELD_HOST_COMPUTED");
    }
    // a plain (non-aggregate) $select accepts it
    expect(gate({ controls: { $select: ["unreadCount"] } })).toBeUndefined();
  });

  it("a hidden input answers Unknown field in every position — no existence oracle", async () => {
    const { controller } = await bind({ hide: ["ownerId"] });
    for (const url of ["?ownerName=x", "?$sort=ownerName"]) {
      expect(messageOf(await controller.query(url)), url).toBe('Unknown field "ownerName"');
    }
  });

  it("a dotted path under a host field is unknown", async () => {
    const { controller } = await bind();
    expect(messageOf(await controller.query("?$select=unreadCount.x"))).toMatch(/Unknown field/);
  });
});

describe("computeHost — typing", () => {
  it("rows and ctx.fields are typed by the bound view (compile-only)", () => {
    class Typed extends AsDbReadableController<typeof THfTicketRow> {
      protected override computeHost(rows: Partial<TRow>[], ctx: TDbComputeHostContext<TRow>) {
        for (const r of rows) {
          if (ctx.fields.has("ownerName")) r.ownerName = String(r.ownerId);
          // @ts-expect-error — not a field of the view
          r.ownerNam = "x";
        }
        // @ts-expect-error — not a field of the view
        ctx.fields.has("ownerNam");
      }
    }
    class Wrong extends AsDbReadableController<typeof THfTicketRow> {
      // @ts-expect-error — rows are the bound view's rows
      protected override computeHost(_rows: number[]) {}
    }
    expect([Typed, Wrong]).toHaveLength(2);
  });
});

let SEQ = 0;

describe("computeHost — insert read-back and resolveQuery", () => {
  it("Prefer: return=representation fills host fields — the read-back is the /one pipeline", async () => {
    getMoostInfact()._cleanup();
    const space = createAdapter();
    const prefix = `hfi${++SEQ}`;

    // a @db.view.writable view: reads the view, writes its table
    @TableController(space.getView(HfTicketModel) as never, prefix)
    @Inherit()
    class Tickets extends AsDbController<typeof THfTicketRow> {
      protected override returnRepresentation(): boolean {
        return true;
      }

      protected override computeHost(rows: Partial<TRow>[], ctx: TDbComputeHostContext<TRow>) {
        expect(ctx.endpoint).toBe("one");
        for (const r of rows) if (ctx.fields.has("ownerName")) r.ownerName = `owner-${r.ownerId}`;
      }
    }
    const send = await bootHttp(Tickets);
    const res = await send(
      "POST",
      `/${prefix}`,
      { id: 7, title: "new", ownerId: 42, status: "open", secret: "x" },
      { prefer: "return=representation" },
    );
    expect(res.status).toBe(201);
    expect(res.body.row).toMatchObject({ id: 7, ownerId: 42, ownerName: "owner-42" });
    expect(res.body.row).not.toHaveProperty("secret");
  });

  it("resolveQuery refuses a host field in select — no hook runs there", async () => {
    getMoostInfact()._cleanup();
    const space = createAdapter();
    await space.getTable(HfTicket).insertMany(structuredClone(TICKETS) as never);
    const prefix = `hfr${++SEQ}`;

    @ReadableController(space.getView(HfTicketRow) as never, prefix)
    @Inherit()
    class Rows extends AsDbReadableController {
      protected override computeHost() {}
    }

    @Controller(`${prefix}c`)
    class Caller {
      @Post("run")
      async run() {
        const target = await useControllerContext().instantiate(Rows);
        try {
          return await target.resolveQuery("", { select: ["ownerName"] });
        } catch (error) {
          return error;
        }
      }
    }
    const send = await bootHttp(Rows, Caller);
    const res = await send("POST", `/${prefix}c/run`, {});
    expect(res.status).toBe(400);
    expect(res.body.errors[0].message).toBe('Unknown field "ownerName"');
  });
});
