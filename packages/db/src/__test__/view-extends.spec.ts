import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace } from "../index";
import dbPlugin from "../plugin";
import { inheritedFields } from "../shared/view-entry";
import { MockAdapter, prepareFixtures } from "./test-utils";

// Thin views (since 0.1.205): `interface TaskRow extends Task` with
// `@db.view.for Task`. A field the view inherits from its entry IS the
// entry's field — it reads the entry's own column under its own name, its
// chain ref (a foreign key's `Customer.id`) is never followed, it carries the
// entry's relations, and the view has no indexes.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-extends.as");
});

const space = () => new DbSpace(() => new MockAdapter());
/** A `$with` entry without filter or controls. */
const rel = (name: string) => ({ name, filter: {}, controls: {} });
/** A type's top-level props. */
const props = (type: any) => type.type.props as Map<string, any>;
/** The column mappings of a view, by view path. */
const mappingsOf = (type: unknown) =>
  new Map(
    space()
      .getView(type as never)
      .getViewColumnMappings()
      .map((m) => [m.viewPath, m]),
  );
const ENTRY_CUSTOMER_ID = {
  viewColumn: "customerId",
  viewPath: "customerId",
  sourceTable: "vx_tasks",
  sourceColumn: "customerId",
};

/** Severity and message of each diagnostic of one `.as` source. */
async function diagnostics(source: string): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "view-extends-"));
  writeFileSync(join(rootDir, "fixture.as"), source);
  const repo = await build({ rootDir, entries: ["fixture.as"], plugins: [tsPlugin(), dbPlugin()] });
  return [...(await repo.diagnostics()).values()].flatMap((messages) =>
    messages.map((m) => `[${m.severity}] ${m.message}`),
  );
}

const fixtureSource = () =>
  readFileSync(new URL("./fixtures/view-extends.as", import.meta.url), "utf8");

const tables = `
@db.table 'vb_customers'
export interface VbCustomer {
    @meta.id
    id: number
    name: string
}

@db.table 'vb_tasks'
export interface VbTask {
    @meta.id
    id: number
    title: string
}
`;

describe("thin views — the inherited field is the entry's field", () => {
  it("an inherited foreign-key field reads the entry's own column, not the table it references", () => {
    const byPath = mappingsOf(fx.VxTaskRow);
    expect(byPath.get("customerId")).toEqual(ENTRY_CUSTOMER_ID);
    // an inherited @db.column keeps the entry's physical name on both sides
    expect(byPath.get("status")).toEqual({
      viewColumn: "task_status",
      viewPath: "status",
      sourceTable: "vx_tasks",
      sourceColumn: "task_status",
    });
    expect(byPath.get("customerSecret")).toMatchObject({
      sourceTable: "vx_tasks",
      sourceColumn: "customerSecret",
    });
    // the view's own join column reads the joined table
    expect(byPath.get("customerName")).toMatchObject({
      sourceTable: "vx_customers",
      sourceColumn: "name",
      nullable: true,
    });
    // navigation fields have no column
    expect([...byPath.keys()]).not.toContain("customer");
  });

  it("building the view writes no read seal into the table's shared field metadata", () => {
    const prop = props(fx.VxTask).get("customerSecret");
    expect(props(fx.VxTaskRow).get("customerSecret")).toBe(prop);
    space().getView(fx.VxTaskRow).getMetadata();
    // following its chain ref (`VxCustomer.secret`, write-only) would seal the TABLE's column
    expect(prop.metadata.has("db.writeOnly")).toBe(false);
    expect(
      space()
        .getTable(fx.VxTask)
        .getMetadata()
        .flatMap.get("customerSecret")
        ?.metadata.has("db.writeOnly"),
    ).toBe(false);
  });

  it("the index and search-index annotations a view inherits stay the table's — the view has none of them", () => {
    const s = space();
    expect([...s.getTable(fx.VxTask).indexes.keys()].length).toBeGreaterThan(0);
    expect(s.getView(fx.VxTaskRow).indexes.size).toBe(0);
  });

  it("a view's own field keeps its index annotations — an engine searches the view itself", () => {
    const indexes = [...space().getView(fx.VxTaskSearch).indexes.values()];
    expect(indexes.map((i) => [i.type, i.name, i.fields.map((f) => f.name)])).toEqual([
      ["fulltext", "vx_customer_ft", ["customerName"]],
    ]);
  });

  it("from / via / to relations it inherits load under the entry table's name", async () => {
    const s = space();
    const view = s.getView(fx.VxTaskRow);
    const seed = (type: unknown, rows: Array<Record<string, unknown>>) => {
      const readable = s.get(type as never);
      (readable.dbAdapter as MockAdapter).store.set(readable.tableName, rows);
    };
    seed(fx.VxTaskRow, [{ id: 1, title: "a", task_status: "open", customerId: 7 }]);
    seed(fx.VxCustomer, [{ id: 7, name: "Ann" }]);
    seed(fx.VxNote, [
      { id: 1, taskId: 1, body: "x" },
      { id: 2, taskId: 1, body: "y" },
      { id: 3, taskId: 2, body: "z" },
    ]);
    seed(fx.VxTag, [{ id: 5, label: "red" }]);
    seed(fx.VxTaskTag, [{ id: 1, taskId: 1, tagId: 5 }]);

    expect(view.relationTableName).toBe("vx_tasks");
    const [row] = (await view.findMany({
      filter: {},
      controls: { $with: [rel("notes"), rel("tags"), rel("customer")] },
    } as never)) as any[];
    expect(row.notes.map((n: any) => n.body)).toEqual(["x", "y"]);
    expect(row.tags.map((t: any) => t.label)).toEqual(["red"]);
    expect(row.customer).toEqual({ id: 7, name: "Ann" });
  });
});

// An `annotate` block on a field the view inherits replaces the prop on the
// view with a shell layered over the table's prop — still the entry's field
// (`isSameProp`, atscript 0.2.29).
describe("thin views — an annotate block on an inherited field keeps it the entry's field", () => {
  it("a labelled foreign key, no join: the mappings build and read the entry's column; the label is the view's, the table keeps its own", () => {
    expect(mappingsOf(fx.VxTaskLabels).get("customerId")).toEqual(ENTRY_CUSTOMER_ID);
    expect(props(fx.VxTaskLabels).get("customerId").metadata.get("meta.label")).toBe("Customer");
    expect(props(fx.VxTask).get("customerId").metadata.get("meta.label")).toBe("Customer id");
    const table = space().getTable(fx.VxTask).getMetadata();
    expect(table.flatMap.get("customerId")?.metadata.get("meta.label")).toBe("Customer id");
  });

  it("a labelled foreign key beside a left join to its table still reads the entry's column, not customers.id", () => {
    expect(mappingsOf(fx.VxTaskLabelsJoined).get("customerId")).toEqual(ENTRY_CUSTOMER_ID);
  });

  it("a block on a non-FK field: the field is still inherited from the entry", () => {
    for (const name of ["title", "customerSecret"]) {
      expect(inheritedFields(fx.VxTaskTitles).has(name)).toBe(true);
    }
    expect(props(fx.VxTaskTitles).get("title").metadata.get("meta.label")).toBe("Task");
  });

  it("a block on a chain-typed field stamps no seal — neither on the table nor on the view", () => {
    const view = space().getView(fx.VxTaskTitles).getMetadata();
    // following its chain ref (`VxCustomer.secret`, write-only) would seal it
    expect(view.flatMap.get("customerSecret")?.metadata.has("db.writeOnly")).toBe(false);
    expect(props(fx.VxTask).get("customerSecret").metadata.has("db.writeOnly")).toBe(false);
  });

  it("a block on an indexed field: its inherited index / search-index keys stay the table's", () => {
    expect(space().getView(fx.VxTaskTitles).indexes.size).toBe(0);
  });

  it("a writable view with blocks on its inherited fields is row-preserving", () => {
    expect(space().getView(fx.VxTaskTitles).rowPreservingProblems()).toEqual([]);
  });

  it("an `annotate … as` copy of the view: the fields its block names stay inherited — the view's mappings, seals and indexes", () => {
    // following `customerId`'s chain ref would read the unjoined `vx_customers`
    expect(mappingsOf(fx.VxTaskLabelsForm)).toEqual(mappingsOf(fx.VxTaskLabels));
    const view = space().getView(fx.VxTaskLabelsForm);
    expect(view.indexes.size).toBe(0);
    expect(view.getMetadata().flatMap.get("customerSecret")?.metadata.has("db.writeOnly")).toBe(
      false,
    );
    expect(props(fx.VxTaskLabelsForm).get("title").metadata.get("meta.label")).toBe("Task");
  });
});

describe("thin views — compile time", () => {
  it("a field inherited from the entry is neither a left-joined read (VW7) nor out of the view's scope", async () => {
    // `customerId: VxCustomer.id` is required and its ref names the left-joined table
    expect(await diagnostics(fixtureSource())).toEqual([]);
  });

  it("extending a @db.table that is not the entry is an error — its fields read a table the view does not", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'vb_rows'
@db.view.for VbTask
export interface VbRow extends VbCustomer {
    title: VbTask.title
}`),
    ).toEqual([
      '[1] A view extends only its @db.view.for entry or plain interfaces — "VbCustomer" brings the fields of "VbCustomer"',
    ]);
  });

  it("an external view extends plain interfaces only — it has no entry", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'vb_external'
export interface VbExternal extends VbTask {}`),
    ).toEqual([
      '[1] A view extends only its @db.view.for entry or plain interfaces — "VbTask" brings the fields of "VbTask"',
    ]);
  });

  it("a plain base interface is fine: its fields are the view's own", async () => {
    expect(
      await diagnostics(`${tables}
export interface VbBase {
    title: VbTask.title
}

@db.view 'vb_rows'
@db.view.for VbTask
export interface VbRow extends VbBase {
    id: VbTask.id
}`),
    ).toEqual([]);
  });
});
