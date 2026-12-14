import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { defineAnnotatedType as $ } from "@atscript/typescript/utils";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { DbSpace } from "../index";
import dbPlugin from "../plugin";
import { MockAdapter, prepareFixtures } from "./test-utils";

// What a view field reads (since 0.1.205): a chain ref names the entry or a
// joined type — anything else is not in the view's FROM clause; a field
// without a chain ref reads the entry's field of the same name, which must
// exist; a conditional @db.agg.sum is never NULL.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-scope.as");
});

const space = () => new DbSpace(() => new MockAdapter());

/** Severity and message of each diagnostic of one `.as` source. */
async function diagnostics(source: string): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "view-scope-"));
  writeFileSync(join(rootDir, "fixture.as"), source);
  const repo = await build({ rootDir, entries: ["fixture.as"], plugins: [tsPlugin(), dbPlugin()] });
  return [...(await repo.diagnostics()).values()].flatMap((messages) =>
    messages.map((m) => `[${m.severity}] ${m.message}`),
  );
}

const tables = `
@db.table 'vc_customers'
export interface VcCustomer {
    @meta.id
    id: number
    name: string
}

@db.table 'vc_tasks'
export interface VcTask {
    @meta.id
    id: number
    title: string
    @db.rel.FK
    customerId?: VcCustomer.id
}
`;

const num = () => $().designType("number").tags("number");

/** A hand-built annotated type, as the compiler emits one. */
function annotated(name: string, define: (h: ReturnType<typeof $>) => unknown): any {
  class T {
    static __is_atscript_annotated_type = true;
    static type = {};
    static metadata = new Map();
    static id = name;
  }
  define($("object", T));
  return T;
}

describe("a chain ref outside the view's scope", () => {
  it("is a compile error naming the missing @db.view.joins — it would read a table the view never joins", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'vc_task_list'
@db.view.for VcTask
export interface VcTaskList {
    id: VcTask.id
    customerName: VcCustomer.name
}`),
    ).toEqual([
      '[1] Field "customerName" reads "VcCustomer", which the view does not join — add `@db.view.joins VcCustomer, …`',
    ]);
  });

  it("is refused at run time too, when the view is first used", () => {
    const Customer = annotated("VcCustomer", (h) =>
      h
        .annotate("db.table", "vc_customers")
        .prop("id", num().annotate("meta.id", true).$type)
        .prop("name", $().designType("string").tags("string").$type),
    );
    const Task = annotated("VcTask", (h) =>
      h
        .annotate("db.table", "vc_tasks")
        .prop("id", num().annotate("meta.id", true).$type)
        .prop("customerId", num().$type),
    );
    const View = annotated("VcTaskList", (h) =>
      h
        .annotate("db.view", "vc_task_list")
        .annotate("db.view.for", () => Task)
        .prop("id", $().ref(Task, ["id"]).$type)
        .prop("customerName", $().ref(Customer, ["name"]).$type),
    );
    expect(() => space().getView(View).getViewColumnMappings()).toThrow(
      `View "vc_task_list" field "customerName": reads "VcCustomer", which is neither the view's entry nor one of its joins — add @db.view.joins`,
    );
  });
});

describe("a field without a chain ref reads the entry's field of the same name", () => {
  it("an error when the entry has no such field — the view would read a missing column", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'vc_task_list'
@db.view.for VcTask
export interface VcTaskList {
    @meta.id
    id: number
    nosuch?: string
}`),
    ).toEqual([
      '[1] Field "nosuch" reads "VcTask.nosuch", which does not exist — type it with a chain ref (`nosuch: Type.field`) or mark it @db.ignore',
    ]);
  });

  it("a warning when the primitive types differ — compatible pairs keep working", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'vc_task_list'
@db.view.for VcTask
export interface VcTaskList {
    @meta.id
    id: number
    title: number
}`),
    ).toEqual(['[2] Field "title" is a number, but "VcTask.title" it reads is a string']);
  });
});

describe("a semantic primitive (`number.timestamp`, `string.email`) is no chain ref", () => {
  const semantic = `
@db.table 'vc_events'
export interface VcEvent {
    @meta.id
    id: number
    kind: string
    email: string.email
    @db.default.now
    createdAt: number.timestamp.created
}
`;

  it("aggregates and same-named fields typed with one compile clean", async () => {
    expect(
      await diagnostics(`${semantic}
@db.view 'vc_event_rows'
@db.view.for VcEvent
export interface VcEventRow {
    id: VcEvent.id
    createdAt: number.timestamp
    email: string.email
}

@db.view 'vc_event_stats'
@db.view.for VcEvent
export interface VcEventStats {
    kind: VcEvent.kind

    @db.agg.max 'createdAt'
    lastAt?: number.timestamp

    @db.agg.count
    n: number.int
}`),
    ).toEqual([]);
  });

  it("a same-named field of another base type still warns", async () => {
    expect(
      await diagnostics(`${semantic}
@db.view 'vc_event_rows'
@db.view.for VcEvent
export interface VcEventRow {
    id: VcEvent.id
    email: number.int
}`),
    ).toEqual(['[2] Field "email" is a number, but "VcEvent.email" it reads is a string']);
  });
});

describe("a conditional @db.agg.sum over a left join (VW7)", () => {
  const view = (field: string) => `${tables}
@db.view 'vc_customer_totals'
@db.view.for VcCustomer
@db.view.joins VcTask, \`VcTask.customerId = VcCustomer.id\`, 'left'
export interface VcCustomerTotals {
    id: VcCustomer.id
${field}
}`;

  it("may be required — it renders COALESCE(…, 0), never NULL", async () => {
    expect(
      await diagnostics(view("    @db.agg.sum 'id', `VcTask.title = 'x'`\n    total: VcTask.id")),
    ).toEqual([]);
  });

  it("an unconditional sum stays optional (NULL on SQL for no row)", async () => {
    expect(await diagnostics(view("    @db.agg.sum 'id'\n    total: VcTask.id"))).toEqual([
      '[1] Field "total" reads from left-joined "VcTask" and must be optional (total?: …)',
    ]);
  });

  it("its column mapping is not nullable, the unconditional one is", () => {
    const mappings = space().getView(fx.VsTicketEstimate).getViewColumnMappings();
    const byPath = new Map(mappings.map((m) => [m.viewPath, m]));
    expect(byPath.get("openEstimate")).toMatchObject({ aggFn: "sum", sourceTable: "vs_issues" });
    expect(byPath.get("openEstimate")?.nullable).toBeUndefined();
    expect(byPath.get("totalEstimate")).toMatchObject({ aggFn: "sum", nullable: true });
  });
});
