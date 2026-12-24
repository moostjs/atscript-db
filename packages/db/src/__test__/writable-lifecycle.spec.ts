import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnnotationSpec, build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbError } from "../db-error";
import { serializeMetaType } from "../meta/serialize";
import dbPlugin from "../plugin";
import { DbSpace } from "../table/db-space";
import { AtscriptDbTable } from "../table/db-table";
import { WRITABLE_KEYS, writableIn } from "../validator";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

// `@db.writable.create` (set by the insert, never changed after) and
// `@db.writable.update` (never set by the insert), since 0.1.213: a write
// drops a field it may not set (`unwritable: "strip"`, the default) or
// refuses it with `FIELD_NOT_WRITABLE` (`"reject"`), in the table layer.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/writable-lifecycle.as");
});

function setup(unwritable?: "strip" | "reject") {
  let last!: MockAdapter;
  const db = new DbSpace(() => (last = new MockAdapter()), unwritable ? { unwritable } : undefined);
  const orders = db.getTable(fx.WlOrder) as AtscriptDbTable<any>;
  const adapter = last;
  adapter.store.set("wl_orders", [{ id: 1, code: "C1", title: "t" }]);
  return { orders, adapter };
}

/** The args of the adapter's last `method` call. */
const sent = (adapter: MockAdapter, method: string) =>
  adapter.calls.findLast((c) => c.method === method)?.args;

const order = (extra: Record<string, unknown> = {}) => ({
  id: 1,
  code: "C1",
  orderType: "std",
  approvedAt: 5,
  title: "t",
  ...extra,
});

/** Whether `type`'s `code` field carries `@db.writable.create`. */
const createOnlyCode = (type: any): boolean =>
  type.type.props.get("code").metadata.has("db.writable.create");

/** A write guard that sets the create-only `code` on every row. */
const guard = (ctx: { rows: unknown[] }) => {
  for (const row of ctx.rows) (row as Record<string, unknown>).code = "G";
};

/** A write guard that sets the update-only `approvedBy` on every row. */
const stamp = (ctx: { rows: unknown[] }) => {
  for (const row of ctx.rows) (row as Record<string, unknown>).approvedBy = "guard";
};

/** A write guard that sets the `number.timestamp.created` `createdAt` on every row. */
const restamp = (ctx: { rows: unknown[] }) => {
  for (const row of ctx.rows) (row as Record<string, unknown>).createdAt = 5;
};

async function refusal(write: Promise<unknown>): Promise<DbError> {
  const error = await write.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DbError);
  expect((error as DbError).code).toBe("FIELD_NOT_WRITABLE");
  return error as DbError;
}

describe("writableIn / WRITABLE_KEYS", () => {
  // WHY: UI and plugin code read the two flags through this one helper.
  it("lists the two flags", () => {
    expect([...WRITABLE_KEYS]).toEqual(["db.writable.create", "db.writable.update"]);
  });

  // WHY: an insert writes all but update-only fields, an update all but create-only ones.
  it.each([
    [[], "insert", true],
    [[], "update", true],
    [["db.writable.create"], "insert", true],
    [["db.writable.create"], "update", false],
    [["db.writable.update"], "insert", false],
    [["db.writable.update"], "update", true],
    [["meta.readonly"], "update", true],
  ] as const)("%j in %s → %j", (keys, write, expected) => {
    const metadata = new Map(keys.map((k) => [k, true]));
    expect(writableIn(metadata, write)).toBe(expected);
  });
});

async function diagnostics(source: string): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "writable-lifecycle-"));
  writeFileSync(join(rootDir, "fixture.as"), source);
  const repo = await build({ rootDir, entries: ["fixture.as"], plugins: [tsPlugin(), dbPlugin()] });
  return [...(await repo.diagnostics()).values()].flat().map((m) => m.message);
}

const table = (body: string) =>
  `@db.table 't'\nexport interface T {\n  @meta.id\n  id: number\n${body}\n}`;

describe("@db.writable.* annotations", () => {
  // WHY: editor completion and hover come from the plugin's annotation specs.
  it("are documented annotation specs without an argument, and no bare @db.writable", async () => {
    const config = (await dbPlugin().config?.({} as any)) as any;
    const { writable } = config.annotations.db;
    expect(Object.keys(writable)).toEqual(["create", "update"]);
    for (const [name, text] of [
      ["create", "on create only"],
      ["update", "never set on create"],
    ]) {
      const spec = writable[name];
      expect(spec).toBeInstanceOf(AnnotationSpec);
      expect(spec.config.description).toContain(text);
      expect(spec.config.description).toContain("FIELD_NOT_WRITABLE");
      expect(spec.config.argument).toBeUndefined();
      expect(spec.config.nodeType).toEqual(["prop"]);
    }
    expect(await diagnostics(table("  @db.writable\n  a: string"))).toEqual([
      'Unknown annotation "@db.writable"',
    ]);
  });

  // WHY: ordinary placements — own and inherited top-level fields, a foreign key, a stamped field — compile clean.
  it("accept top-level fields, an inherited one, a foreign key and an update stamp", async () => {
    expect(
      await diagnostics(`
export interface Base {
  @db.writable.create
  code: string
}
@db.table 'p'
export interface P {
  @meta.id
  id: number
}
@db.table 't'
export interface T extends Base {
  @meta.id
  id: number
  @db.writable.update
  approvedBy?: string
  @db.rel.FK
  @db.writable.create
  pId: P.id
  @db.writable.update
  changedAt: number.timestamp.updated
  @db.writable.create
  address: { street: string }
}`),
    ).toEqual([]);
  });

  // WHY: both flags leave no write that sets the field — the owner's rule: use neither.
  it("refuses both flags on one field", async () => {
    const d = await diagnostics(table("  @db.writable.create\n  @db.writable.update\n  a: string"));
    expect(d).toEqual([
      expect.stringContaining("@db.writable.create cannot coexist with @db.writable.update"),
      expect.stringContaining("@db.writable.update cannot coexist with @db.writable.create"),
    ]);
    expect(d[0]).toContain("use neither");
  });

  // WHY: the key, the version column and a field stamped on every update have a fixed lifecycle.
  it("refuses the primary key, the version column, and create-only on an update stamp", async () => {
    for (const flag of ["create", "update"]) {
      expect(
        await diagnostics(
          `@db.table 't'\nexport interface T {\n  @meta.id\n  @db.writable.${flag}\n  id: number\n}`,
        ),
      ).toEqual([expect.stringContaining(`@db.writable.${flag} cannot coexist with @meta.id`)]);
      expect(
        await diagnostics(table(`  @db.writable.${flag}\n  @db.column.version\n  v: number.int`)),
      ).toEqual([expect.stringContaining("cannot coexist with @db.column.version")]);
    }
    expect(
      await diagnostics(table("  @db.writable.create\n  at: number.timestamp.updated")),
    ).toEqual([expect.stringContaining("cannot coexist with @db.onUpdate.now")]);
    expect(
      await diagnostics(table("  @db.writable.create\n  @db.onUpdate.inc\n  n: number.int")),
    ).toEqual([expect.stringContaining("cannot coexist with @db.onUpdate.inc")]);
  });

  // WHY: a derived column is never written, so a write lifecycle on it is a contradiction.
  it("refuses a derived column", async () => {
    for (const flag of ["create", "update"]) {
      const d = await diagnostics(`@db.table 'orders'
export interface Order {
  @meta.id
  id: number
  @db.json
  payload: { customer: { id: string } }
  @db.column.derived
  @db.writable.${flag}
  customerId: Order.payload.customer.id
}`);
      expect(d).toEqual([
        `@db.column.derived cannot coexist with @db.writable.${flag} — a derived column is never written`,
      ]);
    }
  });

  // WHY: exotic placements are a compile error, never half-supported (inside objects, arrays, navigations, views).
  it("refuses nested, array-element, navigation and view fields", async () => {
    const nested = "must sit on a top-level field of the table";
    expect(await diagnostics(table("  a: {\n    @db.writable.create\n    b: string\n  }"))).toEqual(
      [expect.stringContaining(nested)],
    );
    expect(
      await diagnostics(table("  items: {\n    @db.writable.update\n    b?: string\n  }[]")),
    ).toEqual([expect.stringContaining(nested)]);
    expect(
      await diagnostics(`@db.table 'c'
export interface C {
  @meta.id
  id: number
  @db.rel.FK
  tId: T.id
}
@db.table 't'
export interface T {
  @meta.id
  id: number
  @db.rel.from
  @db.writable.create
  children: C[]
}`),
    ).toEqual([expect.stringContaining("cannot mark a navigation field")]);
    expect(
      await diagnostics(`@db.table 't'
export interface T {
  @meta.id
  id: number
  title: string
}
@db.view 'v'
@db.view.for T
export interface V {
  id: T.id
  @db.writable.create
  title: T.title
}`),
    ).toEqual([expect.stringContaining("cannot mark a view's own field")]);
  });

  // WHY: the caller never writes a created stamp or a counter — a flag on one restates or contradicts it: use neither.
  it("refuses a number.timestamp.created field and an update-only counter", async () => {
    for (const flag of ["create", "update"]) {
      expect(
        await diagnostics(table(`  @db.writable.${flag}\n  at: number.timestamp.created`)),
      ).toEqual([
        `@db.writable.${flag} cannot mark a number.timestamp.created field — the server stamps it on create and no update changes it; use neither`,
      ]);
    }
    expect(
      await diagnostics(table("  @db.writable.update\n  @db.onUpdate.inc\n  n: number.int")),
    ).toEqual([
      "@db.writable.update cannot coexist with @db.onUpdate.inc — the server writes the counter, never the caller — use neither",
    ]);
  });

  // WHY: an insert leaves the column out, and a SQL database refuses the row (NOT NULL): a 500 for every insert.
  it("warns about an update-only field that nothing fills on insert", async () => {
    expect(await diagnostics(table("  @db.writable.update\n  reason: string"))).toEqual([
      expect.stringMatching(/^Field "reason" is empty until an update sets it: .*reason\?: /),
    ]);
    for (const field of [
      "reason?: string",
      "reason: string | null",
      "@db.default ''\n  reason: string",
      "at: number.timestamp.updated",
    ]) {
      expect(await diagnostics(table(`  @db.writable.update\n  ${field}`)), field).toEqual([]);
    }
  });

  // WHY: a nested entry of an annotate block lands below the top level — refused like a flag written there, for @db.onUpdate.inc too.
  it("refuses a nested entry of an annotate block", async () => {
    const nested = "must sit on a top-level field of the table";
    const t = table("  address: { street: string }\n  stats: { n: number.int }");
    expect(
      await diagnostics(`${t}\nannotate T {\n  @db.writable.create\n  address.street\n}`),
    ).toEqual([`@db.writable.create ${nested}, not inside a nested object`]);
    expect(
      await diagnostics(
        `${t}\nexport annotate T as U {\n  @db.writable.update\n  address.street\n}`,
      ),
    ).toEqual([`@db.writable.update ${nested}, not inside a nested object`]);
    expect(await diagnostics(`${t}\nannotate T {\n  @db.onUpdate.inc\n  stats.n\n}`)).toEqual([
      `@db.onUpdate.inc ${nested}, not inside a nested object`,
    ]);
  });

  // WHY: only a chained entry is nested — a block over an `annotate … as` copy names top-level fields, and their other rules still fire.
  it("accept a top-level entry of a block over an annotate … as copy", async () => {
    const t = `${table("  code: string\n  n: number.int\n  address: { street: string }")}\nexport annotate T as U {}\n`;
    expect(await diagnostics(`${t}annotate U {\n  @db.writable.create\n  code\n}`)).toEqual([]);
    expect(await diagnostics(`${t}annotate U {\n  @db.writable.update\n  code\n}`)).toEqual([
      expect.stringContaining('Field "code" is empty until an update sets it'),
    ]);
    expect(await diagnostics(`${t}annotate U {\n  @db.onUpdate.inc\n  n\n}`)).toEqual([]);
    expect(
      await diagnostics(
        `${t}annotate U {\n  @db.writable.create\n  @db.writable.update\n  code\n}`,
      ),
    ).toEqual([
      expect.stringContaining("@db.writable.create cannot coexist with @db.writable.update"),
      expect.stringContaining("@db.writable.update cannot coexist with @db.writable.create"),
    ]);
    expect(
      await diagnostics(`${t}annotate U {\n  @db.writable.create\n  address.street\n}`),
    ).toEqual([
      "@db.writable.create must sit on a top-level field of the table, not inside a nested object",
    ]);
  });
});

describe("table metadata", () => {
  // WHY: the runtime reads the flags as keys of top-level fields; a replace keeps every column of a create-only field.
  it("collects the flagged fields; a create-only field's columns are insert-only", () => {
    const { orders } = setup();
    const meta = orders.getMetadata();
    expect([...meta.createOnly]).toEqual(["code", "orderType", "seats", "tags", "address"]);
    expect([...meta.updateOnly]).toEqual(["approvedBy", "approvedAt", "status"]);
    const insertOnly = orders.fieldDescriptors.filter((fd) => fd.insertOnly).map((fd) => fd.path);
    expect(insertOnly).toEqual(
      expect.arrayContaining([
        "code",
        "orderType",
        "seats",
        "tags",
        "address.street",
        "address.city",
      ]),
    );
    expect(insertOnly).not.toContain("title");
    expect(insertOnly).not.toContain("approvedBy");
  });

  // WHY: document adapters keep a replace's create-only values through insertOnlyPhysical.
  it("lists create-only fields among the insert-only columns of a document adapter", () => {
    const orders = new AtscriptDbTable(fx.WlOrder, new NestedMockAdapter());
    expect(orders.insertOnlyPhysical).toEqual(["code", "orderType", "seats", "tags", "address"]);
  });

  // WHY: a flag reached inside an object (a type used nested) is refused at build, like @db.onUpdate.inc.
  it("refuses a flag below the top level at build", () => {
    const table = new AtscriptDbTable(fx.WlNestedUse, new MockAdapter());
    expect(() => table.getMetadata()).toThrow(
      '@db.writable.create on "address.street" must sit on a top-level field of the table',
    );
  });

  // WHY: @annotate.reset undoes an inherited flag — on an `as` copy and on an extending interface.
  it("honours @annotate.reset", () => {
    expect(createOnlyCode(fx.WlItem)).toBe(true);
    expect(createOnlyCode(fx.WlItemDraft)).toBe(false);
    expect(createOnlyCode(fx.WlChild)).toBe(false);
    expect(createOnlyCode(fx.WlBase)).toBe(true);
  });

  // WHY: like other @db.* field annotations, the flags do not travel across a field ref.
  it("is not passed across a field ref", () => {
    expect(createOnlyCode(fx.WlRef)).toBe(false);
    expect(new AtscriptDbTable(fx.WlRef, new MockAdapter()).getMetadata().createOnly.size).toBe(0);
  });

  // WHY: one set says "never written after the insert" — a created stamp and a create-only field alike.
  it("lists created stamps and create-only fields in one insert-only set", () => {
    const meta = new AtscriptDbTable(fx.WlStamped, new MockAdapter()).getMetadata();
    expect([...meta.insertOnly]).toEqual(["createdAt", "code"]);
    expect([...meta.createOnly]).toEqual(["code"]);
  });
});

describe("validators", () => {
  // WHY: an insert never requires an update-only field, a replace never a create-only one (the row keeps it).
  it("never require a field the write may not set", () => {
    const { orders } = setup();
    const insert = orders.getValidator("insert");
    expect(insert.validate({ id: 2, code: "C2", orderType: "std", title: "t" }, true)).toBe(true);
    expect(insert.validate({ id: 2, code: "C2", orderType: "std" }, true)).toBe(false); // title is required
    const replace = orders.getValidator("bulkReplace");
    expect(replace.validate({ id: 1, approvedAt: 5, title: "t", status: "s" }, true)).toBe(true);
    expect(replace.validate({ id: 1, title: "t", status: "s" }, true)).toBe(false); // approvedAt is required
  });
});

describe('unwritable: "strip" (default)', () => {
  // WHY: an insert drops update-only values; a @db.default still fills the column.
  it("insertOne / insertMany drop update-only fields", async () => {
    const { orders, adapter } = setup();
    await orders.insertOne(order({ id: 2, approvedBy: "x", status: "closed" }));
    expect(sent(adapter, "insertMany")![0]).toEqual([
      {
        id: 2,
        code: "C1",
        orderType: "std",
        title: "t",
        status: "open",
        address__street: null,
        address__city: null,
      },
    ]);
    await orders.insertMany([order({ id: 3, approvedBy: "x" }), order({ id: 4, status: "s" })]);
    for (const row of sent(adapter, "insertMany")![0]) {
      expect(row).not.toHaveProperty("approvedBy");
      expect(row).not.toHaveProperty("approvedAt");
      expect(row.status).toBe("open");
    }
  });

  // WHY: a patch drops create-only values — plain, field operators and array operators — and writes the rest.
  it("updateOne / bulkUpdate / updateMany drop create-only fields", async () => {
    const { orders, adapter } = setup();
    await orders.updateOne({
      id: 1,
      code: "X",
      orderType: "o",
      seats: { $inc: 1 },
      tags: { $insert: ["a"] },
      address: { street: "s", city: "c" },
      title: "new",
    });
    expect(sent(adapter, "updateOne")!.slice(0, 2)).toEqual([{ id: 1 }, { title: "new" }]);

    await orders.bulkUpdate([
      { id: 1, code: "X", title: "a" },
      { id: 2, orderType: "o", approvedBy: "me" },
    ]);
    const patches = adapter.calls.filter((c) => c.method === "updateOne").slice(-2);
    expect(patches.map((c) => c.args[1])).toEqual([{ title: "a" }, { approvedBy: "me" }]);

    await orders.updateMany({ id: 1 }, { orderType: "o", title: "m" });
    expect(sent(adapter, "updateMany")![1]).toEqual({ title: "m" });
  });

  // WHY: a patch with only create-only values writes nothing — an empty patch, the rest of the write proceeds.
  it("a patch left empty is a no-op", async () => {
    const { orders, adapter } = setup();
    expect(await orders.updateOne({ id: 1, code: "X" })).toEqual({
      matchedCount: 1,
      modifiedCount: 0,
    });
    expect(sent(adapter, "updateOne")).toBeUndefined();
  });

  // WHY: a replace never assigns a create-only column (the stored value stays) and may leave it out.
  it("replaceOne / bulkReplace / replaceMany leave create-only fields out", async () => {
    const { orders, adapter } = setup();
    await orders.replaceOne(
      order({ seats: 2, tags: ["a"], address: { street: "s", city: "c" }, status: "s" }),
    );
    expect(sent(adapter, "replaceOne")![1]).toEqual({
      id: 1,
      approvedAt: 5,
      title: "t",
      status: "s",
    });
    await orders.bulkReplace([
      { id: 1, approvedAt: 5, title: "a", status: "s" },
      { id: 2, orderType: "o", approvedAt: 6, title: "b", status: "s" },
    ]);
    const replaced = adapter.calls.filter((c) => c.method === "replaceOne").slice(-2);
    expect(replaced.map((c) => Object.keys(c.args[1]).toSorted())).toEqual([
      ["approvedAt", "id", "status", "title"],
      ["approvedAt", "id", "status", "title"],
    ]);
    await orders.replaceMany({ id: 1 }, { code: "X", approvedAt: 5, title: "m", status: "s" });
    expect(sent(adapter, "replaceMany")![1]).toEqual({ approvedAt: 5, title: "m", status: "s" });
  });

  // WHY: validateRows checks rows as the write would — a stripped field is no problem.
  it("validateRows reports nothing for the fields a write drops", async () => {
    const { orders } = setup();
    expect(await orders.validateRows([order({ approvedBy: "x" })], "insert")).toEqual([]);
    expect(await orders.validateRows([{ id: 1, code: "X", title: "t" }], "patch")).toEqual([]);
  });
});

describe('unwritable: "reject"', () => {
  // WHY: an insert carrying update-only values is refused, one field-level entry per field, before any write.
  it("insertOne / insertMany refuse update-only fields", async () => {
    const { orders, adapter } = setup("reject");
    const error = await refusal(orders.insertOne(order({ id: 2, approvedBy: "x" })));
    expect(error.errors).toEqual([
      {
        path: "approvedBy",
        message: expect.stringContaining('"approvedBy" is never set on create'),
        params: { field: "approvedBy", write: "insert" },
      },
      expect.objectContaining({
        path: "approvedAt",
        params: { field: "approvedAt", write: "insert" },
      }),
    ]);
    const batch = await refusal(
      orders.insertMany([
        order({ id: 2, approvedAt: undefined }),
        order({ id: 3, approvedAt: undefined, status: "s" }),
      ]),
    );
    expect(batch.errors.map((e) => e.path)).toEqual(["[1].status"]);
    expect(sent(adapter, "insertMany")).toBeUndefined();
    await orders.insertOne(order({ id: 4, approvedAt: undefined }));
    expect(sent(adapter, "insertMany")).toBeDefined();
  });

  // WHY: a patch carrying create-only values — plain or with operators — is refused before any write.
  it("updateOne / bulkUpdate / updateMany refuse create-only fields", async () => {
    const { orders, adapter } = setup("reject");
    const one = await refusal(orders.updateOne({ id: 1, code: "X", title: "n" }));
    expect(one.errors).toEqual([
      {
        path: "code",
        message: expect.stringContaining('"code" is set on create only'),
        params: { field: "code", write: "update" },
      },
    ]);
    const ops = await refusal(
      orders.updateOne({ id: 1, seats: { $inc: 1 }, tags: { $insert: ["a"] } }),
    );
    expect(ops.errors.map((e) => e.path)).toEqual(["seats", "tags"]);
    const bulk = await refusal(
      orders.bulkUpdate([
        { id: 1, title: "a" },
        { id: 2, orderType: "o", address: { street: "s", city: "c" } },
      ]),
    );
    expect(bulk.errors.map((e) => e.path)).toEqual(["[1].orderType", "[1].address"]);
    await refusal(orders.updateMany({ id: 1 }, { orderType: "o" }));
    expect(adapter.calls.filter((c) => c.method.startsWith("update"))).toEqual([]);
  });

  // WHY: the key a patch finds its row by is no write, even when the key is create-only.
  it("a create-only unique key that picks the row is accepted", async () => {
    const { orders, adapter } = setup("reject");
    await orders.updateOne({ code: "C1", title: "n" });
    expect(sent(adapter, "updateOne")!.slice(0, 2)).toEqual([{ code: "C1" }, { title: "n" }]);
    await refusal(orders.updateOne({ id: 1, code: "C1", title: "n" }));
  });

  // WHY: a replace carrying a create-only value is refused; one leaving it out is written.
  it("replaceOne / bulkReplace / replaceMany refuse create-only fields", async () => {
    const { orders, adapter } = setup("reject");
    await refusal(orders.replaceOne(order({ status: "s" })));
    const bulk = await refusal(
      orders.bulkReplace([
        { id: 1, approvedAt: 5, title: "a", status: "s" },
        { id: 2, seats: 3, approvedAt: 6, title: "b", status: "s" },
      ]),
    );
    expect(bulk.errors.map((e) => e.path)).toEqual(["[1].seats"]);
    await refusal(
      orders.replaceMany({ id: 1 }, { code: "X", approvedAt: 5, title: "m", status: "s" }),
    );
    expect(sent(adapter, "replaceOne")).toBeUndefined();
    expect(sent(adapter, "replaceMany")).toBeUndefined();
    await orders.replaceOne({ id: 1, approvedAt: 5, title: "t", status: "s" });
    expect(sent(adapter, "replaceOne")![1]).toEqual({
      id: 1,
      approvedAt: 5,
      title: "t",
      status: "s",
    });
  });

  // WHY: validateRows reports what the write would refuse, coded per field.
  it("validateRows reports FIELD_NOT_WRITABLE", async () => {
    const { orders } = setup("reject");
    expect(await orders.validateRows([order({ approvedBy: "x" })], "insert")).toEqual([
      {
        index: 0,
        path: "approvedBy",
        message: expect.any(String),
        code: "FIELD_NOT_WRITABLE",
        params: { field: "approvedBy", write: "insert" },
      },
      expect.objectContaining({ index: 0, path: "approvedAt", code: "FIELD_NOT_WRITABLE" }),
    ]);
    expect(await orders.validateRows([{ id: 1, code: "X" }], "patch")).toEqual([
      expect.objectContaining({ path: "code", code: "FIELD_NOT_WRITABLE" }),
    ]);
  });

  // WHY: "never changed after" holds for server code too — a guard's create-only value is not written.
  it("a guard's create-only value never reaches a patch or replace", async () => {
    const { orders, adapter } = setup("reject");
    await orders.updateOne({ id: 1, title: "n" }, { guard });
    expect(sent(adapter, "updateOne")![1]).toEqual({ title: "n" });
    await orders.replaceOne({ id: 1, approvedAt: 5, title: "t", status: "s" }, { guard });
    expect(sent(adapter, "replaceOne")![1]).not.toHaveProperty("code");
  });

  // WHY: a created stamp is never written after the insert — a guard's value on a patch is dropped as on a replace.
  it("a guard's created-stamp value never reaches a patch", async () => {
    let last!: MockAdapter;
    const db = new DbSpace(() => (last = new MockAdapter()), { unwritable: "reject" });
    const stamped = db.getTable(fx.WlStamped) as AtscriptDbTable<any>;
    await stamped.updateOne({ id: 1, title: "n" }, { guard: restamp });
    expect(sent(last, "updateOne")![1]).toEqual({ title: "n" });
    await stamped.replaceOne({ id: 1, title: "r" }, { guard: restamp });
    expect(sent(last, "replaceOne")![1]).toEqual({ id: 1, title: "r" });
  });

  // WHY: a create form that initialises an update-only field to null must not 400 — an insert's null is no value.
  it("an insert drops an update-only null, never refuses it; a patch still refuses a create-only null", async () => {
    const { orders, adapter } = setup("reject");
    await orders.insertOne(order({ id: 2, approvedAt: null, approvedBy: null }));
    const [row] = sent(adapter, "insertMany")![0];
    expect(row).not.toHaveProperty("approvedAt");
    expect(row).not.toHaveProperty("approvedBy");
    expect(row.status).toBe("open");
    expect(
      (await refusal(orders.updateOne({ id: 1, seats: null }))).errors.map((e) => e.path),
    ).toEqual(["seats"]);
  });

  // WHY: a guard is server code — its update-only value on an insert is dropped like its create-only one on an update, never a 400.
  it("a guard's update-only value never reaches an insert", async () => {
    const { orders, adapter } = setup("reject");
    await orders.insertOne(order({ id: 2, approvedAt: undefined }), { guard: stamp });
    expect(sent(adapter, "insertMany")![0][0]).not.toHaveProperty("approvedBy");
  });

  // WHY: a mistyped mode must not silently strip.
  it("DbSpace refuses an unknown mode", () => {
    expect(() => new DbSpace(() => new MockAdapter(), { unwritable: "drop" as any })).toThrow(
      'DbSpace option "unwritable" must be "strip" or "reject", got "drop"',
    );
  });
});

describe("/meta", () => {
  // WHY: forms read the flags from the served type, so the whitelist must keep them.
  it("the served type carries both flags", () => {
    const served = serializeMetaType(fx.WlOrder) as any;
    expect(served.type.props.code.metadata).toMatchObject({ "db.writable.create": true });
    expect(served.type.props.approvedBy.metadata).toMatchObject({ "db.writable.update": true });
    expect(served.type.props.title.metadata).not.toHaveProperty("db.writable.create");
  });
});
