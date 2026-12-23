import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import { createAdapter as createMemory } from "@atscript/db-memory";
import { createAdapter as createSqlite } from "@atscript/db-sqlite";
import type { DbSpace } from "@atscript/db";
import { SchemaSync } from "@atscript/db/sync";
import { HttpError } from "@moostjs/event-http";

import { AsDbReadableController, type TDbComputeHostContext } from "../as-db-readable.controller";
import { createMockApp, prepareFixtures } from "./test-utils";

/**
 * `@db.compute.host` inputs that are objects, nested leaves and JSON arrays
 * (since 0.1.205): the hook gets each input whole, what was read only for it
 * is stripped without leaving a husk, and an object input counts as visible
 * (and carried) only with its whole subtree. On in-process SQLite, where an
 * object is stored as leaf columns, and on memory as the parity baseline.
 */

let HfNested: any;
let HfNestedRow: any;
let HfPriced: any;
let HfPricedRow: any;

beforeAll(async () => {
  await prepareFixtures();
  ({ HfNested, HfNestedRow, HfPriced, HfPricedRow } = await import("./fixtures/host-fields.as"));
});

const NESTED = [
  {
    id: 1,
    title: "one",
    secret: { hash: "h1", salt: "s1" },
    contact: { phone: "p1", email: "e1" },
    items: [
      { sku: "a", qty: 1 },
      { sku: "b", qty: 2 },
    ],
  },
];

const row = (rows: unknown, i = 0) => (rows as Array<Record<string, unknown>>)[i];

type TBase = new (...args: any[]) => AsDbReadableController;

describe.each([
  { name: "memory", create: () => createMemory(), sql: false },
  { name: "sqlite", create: () => createSqlite(":memory:"), sql: true },
])("host fields with nested inputs — $name", ({ create, sql }) => {
  const spaces: DbSpace[] = [];
  afterAll(async () => {
    for (const space of spaces) await space.close();
  });

  async function nested(Base: TBase = AsDbReadableController, nullContact = false) {
    const space = create();
    spaces.push(space);
    if (sql) await new SchemaSync(space).run([HfNested, HfNestedRow], { force: true });
    await space.getTable(HfNested).insertMany(structuredClone(NESTED) as never);
    const hookSaw: Array<Record<string, unknown>> = [];

    class Ctrl extends Base {
      protected override computeHost(rows: Record<string, unknown>[], ctx: TDbComputeHostContext) {
        for (const r of rows) {
          if (nullContact) r.contact = null;
          hookSaw.push(structuredClone(r));
          for (const field of ctx.fields) r[field] = "d";
        }
      }
    }
    return { controller: new Ctrl(createMockApp(), space.getView(HfNestedRow) as any), hookSaw };
  }

  it("an object input is read whole for the hook and, read only for it, leaves no husk", async () => {
    const { controller, hookSaw } = await nested();
    const rows = await controller.query("?$select=title,secretDigest");
    expect(row(rows)).toEqual({ id: 1, title: "one", secretDigest: "d" });
    expect(hookSaw[0].secret).toEqual({ hash: "h1", salt: "s1" });
  });

  it("without $select the object input is served as a plain field", async () => {
    const { controller } = await nested();
    const rows = await controller.query("");
    expect(row(rows).secretDigest).toBe("d");
    expect(row(rows).secret).toEqual({ hash: "h1", salt: "s1" });
  });

  it("excluding a descendant of an object input still serves the field; only that descendant is stripped", async () => {
    const { controller, hookSaw } = await nested();
    const rows = await controller.query("?$select=-secret.hash");
    expect(row(rows).secretDigest).toBe("d");
    expect(hookSaw[0].secret).toEqual({ hash: "h1", salt: "s1" });
    expect(row(rows).secret).toEqual({ salt: "s1" });
  });

  it("excluding the whole object input still feeds the hook and strips it", async () => {
    const { controller, hookSaw } = await nested();
    const rows = await controller.query("?$select=-secret");
    expect(row(rows).secretDigest).toBe("d");
    expect(hookSaw[0].secret).toEqual({ hash: "h1", salt: "s1" });
    expect(row(rows)).not.toHaveProperty("secret");
  });

  it("selecting into an object input returns the selected part of it; the hook gets it whole", async () => {
    const { controller, hookSaw } = await nested();
    const rows = await controller.query("?$select=title,secret.salt,secretDigest");
    expect(hookSaw[0].secret).toEqual({ hash: "h1", salt: "s1" });
    expect(row(rows)).toEqual({ id: 1, title: "one", secretDigest: "d", secret: { salt: "s1" } });
    // selected whole as well, it is the client's
    const whole = await controller.query("?$select=secret,secret.salt,secretDigest");
    expect(row(whole).secret).toEqual({ hash: "h1", salt: "s1" });
  });

  it("a hook that hands the input object on keeps it whole under the host field", async () => {
    class HandsOn extends AsDbReadableController {
      protected override computeHost(rows: Record<string, unknown>[]) {
        for (const r of rows) r.secretDigest = r.secret;
      }
    }
    const { controller } = await nested();
    const handsOn = new HandsOn(createMockApp(), (controller as any).readable);
    const whole = { hash: "h1", salt: "s1" };
    const picked = await handsOn.query("?$select=secret.salt,secretDigest");
    expect(row(picked)).toEqual({ id: 1, secret: { salt: "s1" }, secretDigest: whole });
    const excluded = await handsOn.query("?$select=-secret.hash");
    expect(row(excluded)).toMatchObject({ secret: { salt: "s1" }, secretDigest: whole });
  });

  it("a selected amount keeps its currency, also when that is an input, and next to a nested amount", async () => {
    const space = create();
    spaces.push(space);
    if (sql) await new SchemaSync(space).run([HfPriced, HfPricedRow], { force: true });
    await space.getTable(HfPriced).insertOne({
      id: 1,
      currency: "EUR",
      total: "10",
      price: { currency: "USD", amount: "5" },
    } as never);
    class Ctrl extends AsDbReadableController {
      protected override computeHost(rows: Record<string, unknown>[], ctx: TDbComputeHostContext) {
        for (const r of rows) for (const field of ctx.fields) r[field] = "s";
      }
    }
    const controller = new Ctrl(createMockApp(), space.getView(HfPricedRow) as any);
    const top = await controller.query("?$select=total,symbols");
    expect(row(top)).toEqual({ id: 1, total: "10", currency: "EUR", symbols: "s" });
    const inner = await controller.query("?$select=price.amount,symbols");
    expect(row(inner)).toEqual({
      id: 1,
      price: { amount: "5", currency: "USD" },
      symbols: "s",
    });
    // an amount read for the hook only brings no currency
    expect(row(await controller.query("?$select=totalText"))).toEqual({ id: 1, totalText: "s" });
    // without a host field
    expect(row(await controller.query("?$select=price.amount"))).toEqual({
      id: 1,
      price: { amount: "5", currency: "USD" },
    });
  });

  it("excluding every leaf of an object input leaves the object out, as without a host field", async () => {
    const { controller, hookSaw } = await nested();
    const rows = await controller.query("?$select=-secret.hash,-secret.salt");
    expect(hookSaw[0].secret).toEqual({ hash: "h1", salt: "s1" });
    expect(row(rows).secretDigest).toBe("d");
    expect(row(rows)).not.toHaveProperty("secret");
    // one leaf is an input, the other one is not
    const contact = await controller.query(
      "?$select=-contact.phone,-contact.email,-contactDigest,-secretDigest",
    );
    expect(row(contact).phoneDigest).toBe("d");
    expect(row(contact)).not.toHaveProperty("contact");
    const none = await controller.query(
      "?$select=-contact.phone,-contact.email,-contactDigest,-phoneDigest",
    );
    expect(row(none)).not.toHaveProperty("contact");
  });

  it("a nested-leaf input leaves no empty parent; a selected sibling keeps its parent", async () => {
    const { controller } = await nested();
    const rows = await controller.query("?$select=title,phoneDigest");
    expect(row(rows)).toEqual({ id: 1, title: "one", phoneDigest: "d" });
    const both = await controller.query("?$select=title,contact.email,phoneDigest");
    expect(row(both).contact).toEqual({ email: "e1" });
  });

  it("a hook-only nested input whose parent is null removes the null parent, unless the client selected it", async () => {
    const { controller } = await nested(AsDbReadableController, true);
    const rows = await controller.query("?$select=title,phoneDigest");
    expect(row(rows)).not.toHaveProperty("contact");
    const kept = await controller.query("?$select=title,contact,phoneDigest");
    expect(row(kept).contact).toBeNull();
  });

  it("a JSON array input is read whole for the hook and stripped from the response", async () => {
    const { controller, hookSaw } = await nested();
    const rows = await controller.query("?$select=title,itemsDigest");
    expect(row(rows)).toEqual({ id: 1, title: "one", itemsDigest: "d" });
    expect(hookSaw[0].items).toEqual(NESTED[0].items);
  });

  // SQL cannot address a path inside a @db.json column (400); memory and Mongo can
  it.skipIf(sql)(
    "excluding a field inside a JSON-array input strips it from every element after the hook read it",
    async () => {
      const { controller, hookSaw } = await nested();
      const rows = await controller.query("?$select=-items.qty");
      expect(row(rows).itemsDigest).toBe("d");
      expect(hookSaw[0].items).toEqual(NESTED[0].items);
      expect(row(rows).items).toEqual([{ sku: "a" }, { sku: "b" }]);
    },
  );

  it("a policy narrowing an object input to all its leaves still serves the field; dropping a leaf drops it", async () => {
    // what a permission layer's include-intersection does to `secret`
    class Narrowing extends AsDbReadableController {
      protected override transformProjection(p: any): any {
        const keys: string[] = Array.isArray(p) ? p : Object.keys(p ?? {});
        const out: Record<string, 1> = {};
        for (const k of keys) {
          if (k === "secret") Object.assign(out, { "secret.hash": 1, "secret.salt": 1 });
          else out[k] = 1;
        }
        return out;
      }
    }
    const { controller, hookSaw } = await nested(Narrowing);
    const rows = await controller.query("?$select=title,secretDigest");
    expect(row(rows).secretDigest).toBe("d");
    expect(hookSaw[0].secret).toEqual({ hash: "h1", salt: "s1" });
    // the narrowing check: the hook would compute from half the input
    class Dropping extends AsDbReadableController {
      protected override transformProjection(p: any): any {
        const keys: string[] = Array.isArray(p) ? p : Object.keys(p ?? {});
        return Object.fromEntries(
          keys.flatMap((k) => (k === "secret" ? ["secret.salt"] : [k])).map((k) => [k, 1]),
        );
      }
    }
    const dropped = await (await nested(Dropping)).controller.query("?$select=title,secretDigest");
    expect(row(dropped)).not.toHaveProperty("secretDigest");
  });

  it("a hidden leaf of an object input hides the host field — in rows and in /meta", async () => {
    class HidesLeaf extends AsDbReadableController {
      protected override hasField(path: string): boolean {
        return path !== "secret.hash" && super.hasField(path);
      }
    }
    const { controller } = await nested(HidesLeaf);
    const res = await controller.query("?$select=title,secretDigest");
    expect(res).toBeInstanceOf(HttpError);
    expect((res as HttpError).message).toContain('Unknown field "secretDigest"');
    const all = await controller.query("");
    expect(row(all)).not.toHaveProperty("secretDigest");
    expect(row(all).contactDigest).toBe("d");
    const meta = await controller.meta();
    expect(meta.fields.secretDigest).toBeUndefined();
    expect(meta.fields.contactDigest?.hostComputed).toBe(true);
  });

  it("an object-typed host field is one /meta field; a hidden input drops it", async () => {
    const { controller } = await nested();
    const meta = await controller.meta();
    expect(meta.fields.titleCard).toMatchObject({ hostComputed: true, readOnly: true });
    expect(meta.fields["titleCard.text"]).toBeUndefined();
    class HidesTitle extends AsDbReadableController {
      protected override hasField(path: string): boolean {
        return path !== "title" && super.hasField(path);
      }
    }
    const hidden = await (await nested(HidesTitle)).controller.meta();
    expect(hidden.fields.titleCard).toBeUndefined();
    expect(hidden.fields.secretDigest?.hostComputed).toBe(true);
  });
});
