import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { AtscriptDbView, DbSpace } from "../index";
import dbPlugin from "../plugin";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

// `@db.view.writable` (since 0.1.205): a view that is its table's read model —
// read through the view, write to the `@db.view.for` table. The compiler
// checks its structure; `rowPreservingProblems()` runs the exact rule (R1–R6)
// when the view is first used.

let fx: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/view-writable.as");
});

const space = (nested = false) =>
  new DbSpace(() => (nested ? new NestedMockAdapter() : new MockAdapter()));
const problems = (type: unknown, nested = false) =>
  space(nested)
    .getView(type as never)
    .rowPreservingProblems();

/** Severity, line (0-based) and message of each diagnostic of one `.as` source. */
async function diagnostics(source: string): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "view-writable-"));
  writeFileSync(join(rootDir, "fixture.as"), source);
  const repo = await build({ rootDir, entries: ["fixture.as"], plugins: [tsPlugin(), dbPlugin()] });
  return [...(await repo.diagnostics()).values()].flatMap((messages) =>
    messages.map((m) => `[${m.severity}] ${m.range.start.line}: ${m.message}`),
  );
}

const tables = `@db.table 'wc_customers'
export interface WcCustomer {
    @meta.id
    id: number
    name: string
}

@db.table 'wc_tasks'
export interface WcTask {
    @meta.id
    id: number
    title: string
    status: string
    @db.rel.FK
    customerId?: WcCustomer.id
}
`;
/** The line (0-based) of the first line after {@link tables}. */
const AFTER = tables.split("\n").length - 1;

describe("@db.view.writable — compile checks", () => {
  it("an eligible view compiles clean (left join on a key, first-row join, @db.compute)", async () => {
    const source = readFileSync(new URL("./fixtures/view-writable.as", import.meta.url), "utf8");
    expect(await diagnostics(source)).toEqual([]);
  });

  it("needs @db.view.for — a view without an entry has no table to write to", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'wc_rows'
@db.view.writable
export interface WcRows {
    @meta.id
    id: number
}`),
    ).toEqual([
      `[1] ${AFTER + 2}: @db.view.writable: the view needs @db.view.for naming the @db.table it writes to`,
    ]);
  });

  it("the entry is a @db.table — a view entry has no rows to write", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'wc_rows'
@db.view.for WcTask
export interface WcRows extends WcTask {}

@db.view 'wc_over_rows'
@db.view.for WcRows
@db.view.writable
export interface WcOverRows extends WcRows {}`),
    ).toEqual([
      `[1] ${AFTER + 6}: @db.view.writable: the entry "WcRows" must be a @db.table — the view writes to it`,
    ]);
  });

  it("the view extends its table — the fields it inherits are the writable ones", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'wc_rows'
@db.view.for WcTask
@db.view.writable
export interface WcRows {
    @meta.id
    id: WcTask.id
    title: WcTask.title
}`),
    ).toEqual([
      `[1] ${AFTER + 3}: @db.view.writable: the view must extend its table — \`export interface WcRows extends WcTask { … }\``,
    ]);
  });

  it("not materialized — its rows lag behind the writes", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'wc_rows'
@db.view.for WcTask
@db.view.materialized
@db.view.writable
export interface WcRows extends WcTask {}`),
    ).toEqual([`[1] ${AFTER + 3}: @db.view.writable: a materialized view lags behind the writes`]);
  });

  it("no aggregates or @db.view.having — groups are not table rows", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'wc_rows'
@db.view.for WcTask
@db.view.having \`tasks > 1\`
@db.view.writable
export interface WcRows extends WcTask {
    @db.agg.count
    tasks: number
}`),
    ).toEqual([
      `[1] ${AFTER + 3}: @db.view.writable: @db.view.having groups rows — a writable view has no aggregates`,
      `[1] ${AFTER + 6}: @db.view.writable: "tasks" is an aggregate (@db.agg.count) — groups are not table rows`,
    ]);
  });

  it("refuses @db.view.filter — writes go to the table past the filter, so it would hide rows writes still reach", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'wc_rows'
@db.view.for WcTask
@db.view.filter \`WcTask.status = 'open'\`
@db.view.writable
export interface WcRows extends WcTask {}`),
    ).toEqual([
      `[1] ${AFTER + 3}: @db.view.writable: @db.view.filter would hide rows that writes still reach (writes go to the table, past the filter) — scope the rows with a transformFilter override or an ARBAC scope instead`,
    ]);
  });

  it("every join is left — an inner join drops table rows from the view", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'wc_rows'
@db.view.for WcTask
@db.view.joins WcCustomer, \`WcCustomer.id = WcTask.customerId\`
@db.view.writable
export interface WcRows extends WcTask {
    customerName: WcCustomer.name
}`),
    ).toEqual([
      `[1] ${AFTER + 3}: @db.view.writable: the join on "WcCustomer" must be 'left' — an inner join drops table rows from the view`,
    ]);
  });

  it("the primary key is the table's — a field the view declares is no @meta.id", async () => {
    expect(
      await diagnostics(`${tables}
@db.view 'wc_rows'
@db.view.for WcTask
@db.view.joins WcCustomer, \`WcCustomer.id = WcTask.customerId\`, 'left'
@db.view.writable
export interface WcRows extends WcTask {
    @meta.id
    customerName?: WcCustomer.name
}`),
    ).toEqual([
      `[1] ${AFTER + 6}: @db.view.writable: "customerName" is @meta.id — the primary key of a writable view is its table's`,
    ]);
  });
});

describe("rowPreservingProblems — the view's rows are 1:1 with its table's", () => {
  it("eligible: a left join on a primary key, a first-row join and a computed field", () => {
    expect(problems(fx.VwTaskRow)).toEqual([]);
    expect(problems(fx.VwTaskRow, true)).toEqual([]);
  });

  it("eligible: a left join on the GROUP BY key of a grouped view (one row per key)", () => {
    expect(problems(fx.VwTaskNoteRow)).toEqual([]);
  });

  it("eligible without extends: the table's key restated under its own name", () => {
    expect(problems(fx.VwExplicitRows)).toEqual([]);
  });

  it("R1: a materialized view lags behind the writes", () => {
    expect(problems(fx.VwMaterialized)).toEqual([
      "it is @db.view.materialized — its rows lag behind the writes",
    ]);
  });

  it("R2: the entry is a table, not a view", () => {
    expect(problems(fx.VwOverView)).toEqual(['its entry "vw_task_rows" is a view, not a table']);
  });

  it("R3: an aggregate makes rows into groups", () => {
    expect(problems(fx.VwStatusCounts)).toContain(
      '"tasks" is an aggregate (@db.agg.count) — groups are not table rows',
    );
  });

  it("R4: a filter would hide rows written through the table", () => {
    expect(problems(fx.VwOpenTasks)).toEqual([
      "it has a @db.view.filter — rows written through the table could vanish from its reads",
    ]);
  });

  it("R5: an inner join drops rows without a match", () => {
    expect(problems(fx.VwInnerRows)).toEqual([
      'the join on "vw_customers" is inner — it drops table rows without a match',
    ]);
  });

  it("R5: a left join on a non-unique column may multiply rows", () => {
    expect(problems(fx.VwByTitle)).toEqual([
      'the join on "vw_customers" may match several rows — join on every column of a primary / unique key of a table, or make it a first-row join',
    ]);
  });

  it("R6: the view's primary key is its table's", () => {
    expect(problems(fx.VwPlainRows)).toEqual([
      "its primary key [] is not its table's [id] — extend the table (`extends`) so its key is the view's",
    ]);
  });

  it("an external view has no known definition", () => {
    expect(problems(fx.VwExternal)).toEqual(["it is an external view — its definition is unknown"]);
  });

  it("is computed once per view", () => {
    const view = space().getView(fx.VwOpenTasks);
    expect(view.rowPreservingProblems()).toBe(view.rowPreservingProblems());
  });
});

describe("AtscriptDbView — the writable read model's handles", () => {
  it("isWritable reads the marker", () => {
    const s = space();
    expect(s.getView(fx.VwTaskRow).isWritable).toBe(true);
    expect(s.getView(fx.VwExplicitRows).isWritable).toBe(false);
  });

  it("entryTable is the @db.view.for table of the view's DbSpace", () => {
    const s = space();
    expect(s.getView(fx.VwTaskRow).entryTable).toBe(s.getTable(fx.VwTask));
    expect(() => s.getView(fx.VwOverView).entryTable).toThrow(
      'View "vw_over_view": its entry "vw_task_rows" is not a table of its DbSpace',
    );
    expect(() => s.getView(fx.VwExternal).entryTable).toThrow(/external view/);
    expect(() => new AtscriptDbView(fx.VwTaskRow, new MockAdapter()).entryTable).toThrow(
      'View "vw_task_rows": its entry "vw_tasks" is not a table of its DbSpace',
    );
  });

  it("assertRowPreserving names the first problem", () => {
    const s = space();
    expect(() => s.getView(fx.VwTaskRow).assertRowPreserving()).not.toThrow();
    expect(() => s.getView(fx.VwOpenTasks).assertRowPreserving()).toThrow(
      'View "vw_open_tasks" cannot be its table\'s read model (@db.view.writable): it has a @db.view.filter — rows written through the table could vanish from its reads',
    );
  });
});
