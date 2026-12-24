import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace, type AtscriptDbReadable } from "../index";
import { hostComputeInputs, planHostSelect, serializeMetaType } from "../meta";
import type { THostComputeFn, THostSelectSource } from "../meta";
import dbPlugin from "../plugin";
import { resolveViewSource } from "../table/view-source";
import type { DbQuery } from "../types";
import { buildValidationContext } from "../validator";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

// `@db.compute.host` (since 0.1.205): a view field the database has no column
// for — the host serving the view (moost-db, a browser client, any runtime)
// fills it after the read. The db layer plans the selection (host keys never
// reach the adapter, their inputs are read) and never fills nor strips.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-host.as");
});

/** `[severity] message` of each diagnostic of one `.as` source. */
async function diagnostics(source: string): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "view-host-"));
  writeFileSync(join(rootDir, "fixture.as"), source);
  const repo = await build({ rootDir, entries: ["fixture.as"], plugins: [tsPlugin(), dbPlugin()] });
  return [...(await repo.diagnostics()).values()].flatMap((messages) =>
    messages.map((m) => `[${m.severity}] ${m.message}`),
  );
}

const TABLES = `@db.table 'hc_users'
export interface HcUser {
    @meta.id
    id: number
    name: string
}

@db.table 'hc_tasks'
export interface HcTask {
    @meta.id
    id: number
    title: string
    status: string
    budget: number

    @db.rel.FK
    ownerId?: HcUser.id

    @db.rel.to
    owner?: HcUser

    @db.writeOnly
    secret?: string
}
`;

/** A view extending `HcTask` with `fields` as its own. */
const view = (fields: string) => `${TABLES}
@db.view 'hc_rows'
@db.view.for HcTask
export interface HcRows extends HcTask {
${fields}
}`;

/** The H5 message of input `name`. */
const input = (name: string, why: string) =>
  `[1] @db.compute.host input '${name}' ${why} — inputs are column-backed fields of this view`;

describe("@db.compute.host — compile rules H1–H7", () => {
  it("the fixture compiles clean: several inputs, a bare marker, display annotations", async () => {
    const source = readFileSync(new URL("./fixtures/view-host.as", import.meta.url), "utf8");
    expect(await diagnostics(source)).toEqual([]);
  });

  it("H1: a table field is refused — a table declares only real fields", async () => {
    expect(
      await diagnostics(`@db.table 'hc_t'
export interface HcT {
    @meta.id
    id: number

    @db.compute.host 'id'
    label?: string
}`),
    ).toEqual(["[1] @db.compute.host is only valid on a top-level field of a @db.view"]);
  });

  it("H1: a field inside a nested object is refused — host keys are top-level identifiers", async () => {
    expect(
      await diagnostics(
        view(`    extra?: {
        @db.compute.host 'id'
        label?: string
    }`),
      ),
    ).toContain("[1] @db.compute.host is only valid on a top-level field of a @db.view");
  });

  // WHY: an annotate block's nested entry lands below the top level — refused at compile time like one written there.
  it("H1: a nested entry of an annotate block is refused", async () => {
    expect(
      await diagnostics(`${view(`    @db.ignore
    extra?: {
        label?: string
    }`)}
annotate HcRows {
    @db.compute.host 'id'
    extra.label
}`),
    ).toEqual(["[1] @db.compute.host is only valid on a top-level field of a @db.view"]);
  });

  // WHY: only a chained entry is nested — a block over an `annotate … as` copy names a top-level field.
  it("H1: a top-level entry of a block over an annotate … as copy is accepted", async () => {
    expect(
      await diagnostics(`${view(`    @db.compute.host 'title'
    label?: string`)}
export annotate HcRows as HcRowsCopy {}
annotate HcRowsCopy {
    @db.compute.host 'id'
    label
}`),
    ).toEqual([]);
  });

  it("H2: the field must be optional — rows from the database never carry it", async () => {
    expect(
      await diagnostics(
        view(`    @db.compute.host 'ownerId'
    ownerName: string`),
      ),
    ).toEqual([
      '[1] Field "ownerName" is host-computed and must be optional (ownerName?: …) — the database never returns it',
    ]);
  });

  it("H4: a column annotation is refused (no column), @meta.id too; display keys pass", async () => {
    expect(
      await diagnostics(
        view(`    @db.compute.host 'ownerId'
    @db.column 'owner_name'
    @meta.label 'Owner'
    ownerName?: string

    @db.compute.host 'id'
    @meta.id
    alias?: number`),
      ),
    ).toEqual([
      "[1] @db.compute.host cannot coexist with @db.column — a host-computed field has no column",
      "[1] @db.compute.host cannot coexist with @meta.id — a host-computed field has no column",
    ]);
  });

  it("H5: an input must be a column-backed field of this view", async () => {
    const messages = await diagnostics(
      view(`    @db.compute.host 'nope'
    a?: string

    @db.compute.host 'a'
    b?: string

    @db.ignore
    note?: string

    @db.compute.host 'note'
    c?: string

    @db.compute.host 'owner'
    d?: string

    @db.compute.host 'secret'
    e?: string`),
    );
    expect(messages).toEqual([
      input("nope", 'is not a field of "HcRows"'),
      input("a", "is host-computed itself"),
      input("note", "is @db.ignore'd (no column)"),
      input("owner", "is a navigation field"),
      input("secret", "is @db.writeOnly (a sealed value cannot be read)"),
    ]);
  });

  it("H5: a field sealed by its write-only source is refused too, an inherited plain field passes", async () => {
    expect(
      await diagnostics(`${TABLES}
@db.view 'hc_list'
@db.view.for HcTask
export interface HcList {
    id: HcTask.id
    pin?: HcTask.secret

    @db.compute.host 'pin'
    masked?: string

    @db.compute.host 'id'
    label?: string
}`),
    ).toEqual([
      "[1] @db.compute.host input 'pin' is @db.writeOnly (a sealed value cannot be read) — inputs are column-backed fields of this view",
    ]);
  });

  it("H5: an object holding a @db.writeOnly field is refused, own or through its source — the seal narrows it, so the host would never get it whole", async () => {
    expect(
      await diagnostics(`@db.table 'hc_keys'
export interface HcKey {
    @meta.id
    id: number

    secret: {
        @db.writeOnly
        hash: string

        salt: string

        algo: {
            name: string

            @db.writeOnly
            pepper: string
        }
    }

    vault: {
        inner: {
            @db.writeOnly
            code: string
        }
    }

    plain: {
        a: string
        b: string
    }
}

@db.view 'hc_key_rows'
@db.view.for HcKey
export interface HcKeyRows extends HcKey {
    @db.compute.host 'secret'
    a?: string

    @db.compute.host 'secret.algo'
    b?: string

    @db.compute.host 'vault'
    c?: string

    @db.compute.host 'secret.salt'
    @db.compute.host 'secret.algo.name'
    @db.compute.host 'plain'
    d?: string
}

@db.view 'hc_key_list'
@db.view.for HcKey
export interface HcKeyList {
    id: HcKey.id
    box: HcKey.secret

    @db.compute.host 'box'
    e?: string
}`),
    ).toEqual([
      input(
        "secret",
        `holds the @db.writeOnly field "secret.hash" (a sealed value cannot be read); name its readable fields instead ('secret.salt', 'secret.algo.name')`,
      ),
      input(
        "secret.algo",
        `holds the @db.writeOnly field "secret.algo.pepper" (a sealed value cannot be read); name its readable fields instead ('secret.algo.name')`,
      ),
      input(
        "vault",
        `holds the @db.writeOnly field "vault.inner.code" (a sealed value cannot be read); it has no readable field`,
      ),
      input(
        "box",
        `holds the @db.writeOnly field "box.hash" (a sealed value cannot be read); name its readable fields instead ('box.salt', 'box.algo.name')`,
      ),
    ]);
  });

  it("H5: an input inside a value stored as one column (@db.json, @db.encrypted) is refused — the whole field is the input; a path through an array does not resolve", async () => {
    expect(
      await diagnostics(`@db.table 'hc_docs'
export interface HcDoc {
    @meta.id
    id: number

    @db.json
    meta: { tag: string }

    @db.encrypted
    card?: { num: string }

    items: { qty: number }[]

    address: { city: string }
}

@db.view 'hc_doc_rows'
@db.view.for HcDoc
export interface HcDocRows extends HcDoc {
    @db.compute.host 'meta.tag'
    a?: string

    @db.compute.host 'card.num'
    b?: string

    @db.compute.host 'items.qty'
    c?: string

    @db.compute.host 'meta'
    @db.compute.host 'card'
    @db.compute.host 'address.city'
    d?: string
}`),
    ).toEqual([
      input(
        "meta.tag",
        `is inside the @db.json field "meta", stored as one value; name the whole field ('meta')`,
      ),
      input(
        "card.num",
        `is inside the @db.encrypted field "card", stored as one value; name the whole field ('card')`,
      ),
      input("items.qty", 'is not a field of "HcDocRows"'),
    ]);
  });

  it("H6: an input listed twice, and a bare marker mixed with inputs, are refused", async () => {
    expect(
      await diagnostics(
        view(`    @db.compute.host 'status'
    @db.compute.host 'status'
    a?: string

    @db.compute.host
    @db.compute.host 'title'
    b?: string`),
      ),
    ).toEqual([
      "[1] @db.compute.host input 'status' is listed twice",
      "[1] A bare @db.compute.host declares no inputs — it cannot be combined with inputs",
    ]);
  });

  it("H7: a view reading an upstream view's host field (chain ref or same name) is refused — it has no column", async () => {
    expect(
      await diagnostics(
        `${view(`    @db.compute.host 'ownerId'
    ownerName?: string`)}

@db.view 'hc_over'
@db.view.for HcRows
export interface HcOver {
    id: HcRows.id
    label?: HcRows.ownerName
    ownerName?: string
}`,
      ),
    ).toEqual([
      '[1] Field "label" reads "HcRows.ownerName", which is host-computed and has no column — declare it on this view with @db.compute.host',
      '[1] Field "ownerName" reads "HcRows.ownerName", which is host-computed and has no column — declare it on this view with @db.compute.host',
    ]);
  });

  it("a host field is no @db.compute operand — it has no column", async () => {
    expect(
      await diagnostics(
        view(`    @db.compute.host 'budget'
    estimate?: number

    @db.compute \`estimate * 2\`
    twice?: number`),
      ),
    ).toEqual([
      "[1] @db.compute operand 'estimate' is host-computed (no column) — operands must be number fields",
    ]);
  });
});

const space = () => new DbSpace(() => new MockAdapter());

describe("@db.compute.host — runtime metadata", () => {
  it("records each host field's inputs (a bare marker: none) and ignores the field", () => {
    const rows = space().getView(fx.VhTaskRow);
    expect([...rows.hostComputedFields]).toEqual([
      ["ownerName", ["ownerId"]],
      ["summary", ["status", "title"]],
      ["quote", []],
    ]);
    for (const name of ["ownerName", "summary", "quote"]) {
      expect(rows.ignoredFields.has(name), name).toBe(true);
    }
  });

  it("hostComputeInputs (browser-safe, @atscript/db/meta) reads the inputs from the metadata value", () => {
    const inputs = (name: string) =>
      hostComputeInputs(fx.VhTaskRow.type.props.get(name).metadata.get("db.compute.host"));
    expect(inputs("ownerName")).toEqual(["ownerId"]);
    expect(inputs("summary")).toEqual(["status", "title"]);
    expect(inputs("quote")).toEqual([]);
  });

  it("the descriptor carries hostComputed.inputs; no column, SELECT or view mapping", () => {
    const rows = space().getView(fx.VhTaskRow);
    const fd = (path: string) => rows.fieldDescriptors.find((d) => d.path === path)!;
    expect(fd("ownerName")).toMatchObject({ ignored: true, hostComputed: { inputs: ["ownerId"] } });
    expect(fd("quote").hostComputed).toEqual({ inputs: [] });
    expect(fd("title").hostComputed).toBeUndefined();
    const columns = rows.getMetadata().columnDescriptors.map((d) => d.path);
    expect(columns).not.toContain("ownerName");
    expect(rows.getViewColumnMappings().map((m) => m.viewPath)).not.toContain("ownerName");
  });

  it("an exclusion's inverted column list holds no host field (SQL would read a missing column)", () => {
    const meta = space().getView(fx.VhTaskRow).getMetadata();
    expect(meta.allPhysicalFields).toContain("ownerId");
    expect(meta.allPhysicalFields).not.toContain("ownerName");
    expect(meta.allPhysicalFields).not.toContain("quote");
  });

  it("a downstream view reading a host field fails at run time too (the compile error's twin)", () => {
    expect(() => resolveViewSource(fx.VhTaskRow, "ownerName", false)).toThrow(
      '"ownerName" has no column — "ownerName" is @db.ignore, host-computed or a navigation relation',
    );
  });
});

/** The rejection of `promise` (fails when it resolves). */
async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("@db.compute.host — query guards", () => {
  const cases: Array<[label: string, run: (rows: any) => Promise<unknown>, op: string]> = [
    ["filter", (rows) => rows.findMany({ filter: { ownerName: "Ann" }, controls: {} }), "filter"],
    [
      "count filter",
      (rows) => rows.count({ filter: { ownerName: "Ann" }, controls: {} }),
      "filter",
    ],
    [
      "$sort",
      (rows) => rows.findMany({ filter: {}, controls: { $sort: { ownerName: 1 } } }),
      "sort",
    ],
    [
      "$groupBy",
      (rows) =>
        rows.aggregate({
          filter: {},
          controls: {
            $groupBy: ["ownerName"],
            $select: ["ownerName", { $fn: "count", $field: "*" }],
          },
        }),
      "groupBy",
    ],
    [
      "aggregate $field",
      (rows) =>
        rows.aggregate({
          filter: {},
          controls: {
            $groupBy: ["status"],
            $select: ["status", { $fn: "max", $field: "ownerName" }],
          },
        }),
      "aggregate",
    ],
    [
      "$having",
      (rows) =>
        rows.aggregate({
          filter: {},
          controls: {
            $groupBy: ["status"],
            $select: ["status", { $fn: "count", $field: "*" }],
            $having: { ownerName: "Ann" },
          },
        }),
      "having",
    ],
  ];

  it.each(cases)(
    "%s on a host field → INVALID_QUERY / FIELD_HOST_COMPUTED (the value exists only after the read)",
    async (_label, run, op) => {
      const err = await rejection(run(space().getView(fx.VhTaskRow)));
      expect(err.code).toBe("INVALID_QUERY");
      expect(err.errors[0]).toMatchObject({
        path: "ownerName",
        code: "FIELD_HOST_COMPUTED",
        params: { field: "ownerName", op },
      });
      expect(err.errors[0].message).toMatch(
        /^Cannot .* "ownerName" — it is computed by the host after the read$/,
      );
    },
  );

  it("$select of a host field is allowed — the read plans its inputs", async () => {
    await expect(
      space()
        .getView(fx.VhTaskRow)
        .findMany({ filter: {}, controls: { $select: ["ownerName"] } }),
    ).resolves.toEqual([]);
  });
});

/** A source with the fixture's host fields, or `hosts`. */
const SOURCE: THostSelectSource = {
  hostComputedFields: new Map<string, readonly string[]>([
    ["ownerName", ["ownerId"]],
    ["summary", ["status", "title"]],
    ["quote", []],
  ]),
  preferredId: ["id"],
};

/** A caller who cannot see `ownerId`. */
const hideOwnerId = (path: string) => path !== "ownerId";

type TRow = { id: number; ownerId?: number; ownerName?: string };

/** A host computation typed over the view row: `ctx.fields` names its fields. */
const fillOwner: THostComputeFn<TRow> = (rows, ctx) => {
  for (const row of rows) if (ctx.fields.has("ownerName")) row.ownerName = `#${row.ownerId}`;
};

describe("planHostSelect (browser-safe, @atscript/db/meta)", () => {
  it("no $select: every visible host field is requested, the read (all fields) is unchanged", () => {
    expect(planHostSelect(SOURCE, undefined)).toEqual({
      select: undefined,
      requested: ["ownerName", "summary", "quote"],
      inputsOnly: [],
    });
  });

  it("selecting a host field drops it from the read and adds its inputs, stripped again", () => {
    expect(planHostSelect(SOURCE, ["id", "ownerName"])).toEqual({
      select: ["id", "ownerId"],
      requested: ["ownerName"],
      inputsOnly: ["ownerId"],
    });
    expect(planHostSelect(SOURCE, { id: 1, summary: 1 })).toEqual({
      select: { id: 1, status: 1, title: 1 },
      requested: ["summary"],
      inputsOnly: ["status", "title"],
    });
  });

  it("an input the caller selected itself is read once and kept — it is the caller's data", () => {
    expect(planHostSelect(SOURCE, ["ownerId", "ownerName"])).toEqual({
      select: ["ownerId"],
      requested: ["ownerName"],
      inputsOnly: [],
    });
  });

  it("an invisible input hides the host field: not requested, its inputs not read", () => {
    expect(planHostSelect(SOURCE, ["id", "ownerName"], hideOwnerId)).toEqual({
      select: ["id"],
      requested: [],
      inputsOnly: [],
    });
    expect(planHostSelect(SOURCE, undefined, hideOwnerId).requested).toEqual(["summary", "quote"]);
  });

  it("an input-free host field alone reads the preferred id (an empty inclusion reads all), stripped again", () => {
    expect(planHostSelect(SOURCE, ["quote"])).toEqual({
      select: ["id"],
      requested: ["quote"],
      inputsOnly: ["id"],
    });
  });

  it("without a preferred id, the fallback field stands in — never an empty inclusion (every column)", () => {
    const keyless = { hostComputedFields: SOURCE.hostComputedFields, preferredId: [] };
    expect(planHostSelect({ ...keyless, fallbackField: "title" }, ["quote"])).toEqual({
      select: ["title"],
      requested: ["quote"],
      inputsOnly: ["title"],
    });
    // the only named host field is not served: the same stand-in
    expect(
      planHostSelect({ ...keyless, fallbackField: "title" }, ["ownerName"], hideOwnerId),
    ).toEqual({ select: ["title"], requested: [], inputsOnly: ["title"] });
    // a source with neither: refused, as reading every field would show hidden ones
    for (const select of [["quote"], { quote: 1 }]) {
      expect(() => planHostSelect(keyless, select)).toThrow("it excludes every field");
    }
  });

  it("an exclusion requests every host field it keeps; an excluded input is read and stripped", () => {
    expect(planHostSelect(SOURCE, { ownerId: 0, summary: 0 })).toEqual({
      select: undefined,
      requested: ["ownerName", "quote"],
      inputsOnly: ["ownerId"],
    });
    expect(planHostSelect(SOURCE, { budget: 0, ownerName: 0 })).toEqual({
      select: { budget: 0 },
      requested: ["summary", "quote"],
      inputsOnly: [],
    });
  });

  it("a $select naming no host field passes through as is", () => {
    const select = ["id", "title"];
    expect(planHostSelect(SOURCE, select).select).toBe(select);
  });

  it("the neutral host-computation types are generic over the view row", () => {
    const rows: TRow[] = [{ id: 1, ownerId: 7 }];
    void fillOwner(rows, { fields: new Set(["ownerName"] as const) });
    expect(rows[0].ownerName).toBe("#7");
  });
});

describe("@db.compute.host — the read path", () => {
  /** The view over a mock, and the `$select` each adapter read got. */
  function reads() {
    const s = space();
    const rows = s.getView(fx.VhTaskRow);
    const adapter = rows.dbAdapter as MockAdapter;
    adapter.store.set(rows.tableName, [
      { id: 1, title: "a", status: "open", budget: 5, ownerId: 7 },
    ]);
    // the reads (a mock `findManyWithCount` also counts)
    const selects = () =>
      adapter.calls
        .filter((c) => c.method !== "count")
        .map((c) => (c.args[0] as DbQuery).controls?.$select?.asArray);
    return { rows, selects };
  }

  it("findMany / findOne / findManyWithCount / findById never send a host key; its inputs are read", async () => {
    const { rows, selects } = reads();
    const controls = { $select: ["title", "ownerName", "summary"] };
    await rows.findMany({ filter: {}, controls });
    await rows.findOne({ filter: {}, controls });
    await rows.findManyWithCount({ filter: {}, controls });
    await rows.findById(1, { controls: { $select: ["ownerName"] } } as never);
    const read = selects();
    expect(read).toHaveLength(4);
    for (const select of read.slice(0, 3)) {
      expect(select).toEqual(expect.arrayContaining(["title", "ownerId", "status"]));
      expect(select).not.toContain("ownerName");
      expect(select).not.toContain("summary");
    }
    expect(read[3]).toContain("ownerId");
    expect(read[3]).not.toContain("ownerName");
  });

  it("the db layer never fills nor strips: rows carry the inputs, no host value", async () => {
    const { rows } = reads();
    const [row] = await rows.findMany({ filter: {}, controls: { $select: ["ownerName"] } });
    expect(row).toMatchObject({ ownerId: 7 });
    expect(row).not.toHaveProperty("ownerName");
  });

  it("a view without a key: an input-free host field alone reads the view's first column", async () => {
    const badges = space().getView(fx.VhTaskBadge);
    await badges.findMany({ filter: {}, controls: { $select: ["badge"] } });
    const [call] = (badges.dbAdapter as MockAdapter).calls;
    expect((call!.args[0] as DbQuery).controls?.$select?.asArray).toEqual(["title"]);
  });

  it("without $select no host field is requested — the read is unchanged", async () => {
    const { rows, selects } = reads();
    await rows.findMany({ filter: {}, controls: {} });
    expect(selects()).toEqual([undefined]);
  });

  it("an exclusion naming no host field is kept as written", async () => {
    const { rows, selects } = reads();
    await rows.findMany({ filter: {}, controls: { $select: { budget: 0 } } });
    expect(selects()[0]).not.toContain("budget");
  });
});

describe("@db.compute.host — /meta serialization", () => {
  it("serves db.compute.host as the input list ([] for a bare marker) and db.compute as the marker true", () => {
    const props = (serializeMetaType(fx.VhTaskRow).type as any).props;
    expect(props.ownerName.metadata["db.compute.host"]).toEqual(["ownerId"]);
    expect(props.summary.metadata["db.compute.host"]).toEqual(["status", "title"]);
    expect(props.quote.metadata["db.compute.host"]).toEqual([]);
    expect(props.doubled.metadata["db.compute"]).toBe(true);
    // display annotations travel with it
    expect(props.ownerName.metadata["meta.label"]).toBe("Owner");
    expect(props.quote.metadata["db.amount.currency"]).toBe("EUR");
  });
});

/** Descriptor paths of `readable` at or below `field`. */
const under = (readable: AtscriptDbReadable, field: string) =>
  readable.fieldDescriptors
    .map((fd) => fd.path)
    .filter((path) => path === field || path.startsWith(`${field}.`));

/** The client validation context's flat-map paths of `type`. */
const flatKeys = (type: any) => [...buildValidationContext(type).flatMap.keys()];

describe("@db.compute.host / @db.ignore — a field of any type is one value, no columns", () => {
  const spaces = [
    ["relational", () => new DbSpace(() => new MockAdapter())],
    ["document", () => new DbSpace(() => new NestedMockAdapter())],
  ] as const;

  it.each(spaces)(
    "%s: a view with host fields typed by a @db.table interface, an array of one and {} loads — one descriptor each, nothing below",
    (_kind, makeSpace) => {
      const view = makeSpace().getView(fx.VhTaskTicket);
      for (const field of ["ticket", "tickets", "empty"]) {
        expect(under(view, field), field).toEqual([field]);
        const fd = view.fieldDescriptors.find((d) => d.path === field)!;
        expect(fd, field).toMatchObject({ ignored: true, hostComputed: { inputs: ["ownerId"] } });
        expect(
          [...view.flatMap.keys()].some((p) => p.startsWith(`${field}.`)),
          field,
        ).toBe(false);
      }
      // the table type's annotations stay the table's
      expect([...view.indexes.keys()]).toEqual([]);
      expect([...view.foreignKeys.keys()]).toEqual([]);
      expect([...view.relations.keys()]).toEqual([]);
      expect(view.derivedFields.size).toBe(0);
      expect(view.versionColumn).toBeUndefined();
      expect(view.getMetadata().columnDescriptors.map((d) => d.path)).toEqual([
        "id",
        "title",
        "ownerId",
      ]);
    },
  );

  it.each(spaces)(
    "%s: $select of the host field plans its inputs; a path below it → INVALID_QUERY",
    async (_kind, makeSpace) => {
      const view = makeSpace().getView(fx.VhTaskTicket);
      await expect(
        view.findMany({ filter: {}, controls: { $select: ["ticket"] } }),
      ).resolves.toEqual([]);
      for (const query of [
        { filter: {}, controls: { $select: ["ticket.id"] } },
        { filter: {}, controls: { $sort: { "tickets.id": 1 } } },
        { filter: { "ticket.id": 1 }, controls: {} },
      ]) {
        const err = await rejection(view.findMany(query as never));
        expect(err.code).toBe("INVALID_QUERY");
      }
    },
  );

  it("/meta keeps the host field's full nested type", () => {
    const props = (serializeMetaType(fx.VhTaskTicket).type as any).props;
    expect(Object.keys(props.ticket.type.props)).toEqual([
      "id",
      "payload",
      "amount",
      "version",
      "ownerId",
      "owner",
    ]);
    expect(props.tickets.type.kind).toBe("array");
  });

  it("the validation context of a compiled type stops at host and ignored fields too", () => {
    expect(flatKeys(fx.VhTaskTicket).filter((p) => p.includes("."))).toEqual([]);
    expect(flatKeys(fx.VhNote).filter((p) => p.includes("."))).toEqual([]);
  });

  it.each(spaces)(
    "%s: a table's @db.ignore field typed by a @db.table interface (or an array of one) loads; nothing below it is a column",
    async (_kind, makeSpace) => {
      const notes = makeSpace().getTable(fx.VhNote);
      expect(under(notes, "draft")).toEqual(["draft"]);
      expect(under(notes, "drafts")).toEqual(["drafts"]);
      expect([...notes.indexes.keys()]).toEqual([]);
      expect(notes.versionColumn).toBeUndefined();
      expect(notes.getMetadata().columnDescriptors.map((d) => d.path)).toEqual(["id", "text"]);
      await notes.insertOne({
        id: 1,
        text: "a",
        draft: { id: 2, payload: { amount: 1 }, version: 0 },
      });
      const adapter = notes.dbAdapter as MockAdapter;
      expect(adapter.store.get(notes.tableName)).toEqual([{ id: 1, text: "a" }]);
    },
  );
});
