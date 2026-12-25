import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import dbPlugin from "../plugin";
import { AtscriptDbTable } from "../table/db-table";
import { MockAdapter, prepareFixtures } from "./test-utils";

async function diagnostics(source: string): Promise<Array<[severity: number, message: string]>> {
  const rootDir = mkdtempSync(join(tmpdir(), "append-only-"));
  writeFileSync(join(rootDir, "m.as"), source);
  const repo = await build({ rootDir, entries: ["m.as"], plugins: [tsPlugin(), dbPlugin()] });
  return [...(await repo.diagnostics()).values()]
    .flat()
    .map((m) => [m.severity ?? 1, m.message] as [number, string]);
}

const ACCOUNT = `
@db.table 'accounts'
export interface Account {
    @meta.id
    id: number
}
`;

/** An append-only table with `onTable` above it and `onKey` on its foreign key. */
const model = (onTable: string[] = [], onKey: string[] = []) => `${ACCOUNT}
${["@db.table 'entries'", "@db.table.appendOnly", ...onTable].join("\n")}
export interface Entry {
    @meta.id
    id: number
    ${["@db.rel.FK", ...onKey].join("\n    ")}
    accountId?: Account.id
}
`;

describe("@db.table.appendOnly, compiled", () => {
  it.each([[[]], [["@db.rel.onDelete 'restrict'"]], [["@db.rel.onDelete 'noAction'"]]])(
    "takes a foreign key with %j",
    async (onKey) => {
      expect(await diagnostics(model([], onKey))).toEqual([]);
      expect(await diagnostics(model(["@db.sync.method 'recreate'"], onKey))).toEqual([]);
    },
  );

  it.each(["onDelete", "onUpdate"])("refuses a @db.rel.%s that writes its rows", async (when) => {
    for (const action of ["cascade", "setNull"]) {
      const found = await diagnostics(model([], [`@db.rel.${when} '${action}'`]));
      expect(found).toHaveLength(1);
      expect(found[0]![0]).toBe(1);
      expect(found[0]![1]).toContain(`Field "accountId": @db.rel.${when} "${action}"`);
    }
  });

  it("refuses one on an inherited field, and one an annotate block writes", async () => {
    const inherited = await diagnostics(`${ACCOUNT}
export interface Base {
    @meta.id
    id: number
    @db.rel.FK
    @db.rel.onDelete 'cascade'
    accountId: Account.id
}
@db.table 'entries'
@db.table.appendOnly
export interface Entry extends Base {
    amount: number
}
`);
    expect(inherited.map(([, m]) => m).join()).toContain('Field "accountId"');
    const block = await diagnostics(`${model()}
annotate Entry {
    @db.rel.onDelete 'cascade'
    accountId
}
`);
    expect(block.map(([, m]) => m).join()).toContain('Field "accountId"');
  });

  // WHY: the check read the base's field, so the author's own 'restrict' did not count.
  it("reads an inherited field as an annotate block of the table writes it", async () => {
    const withBlock = (base: string, own: string) =>
      diagnostics(`${ACCOUNT}
export interface Base {
    @meta.id
    id: number
    @db.rel.FK
    @db.rel.onDelete '${base}'
    accountId: Account.id
}
@db.table 'entries'
@db.table.appendOnly
export interface Entry extends Base {
    amount: number
}
annotate Entry {
    @db.rel.onDelete '${own}'
    accountId
}
`);
    expect(await withBlock("cascade", "restrict")).toEqual([]);
    expect((await withBlock("restrict", "cascade")).map(([, m]) => m).join()).toContain(
      'Field "accountId"',
    );
  });

  it("refuses @db.sync.method 'drop'", async () => {
    const found = await diagnostics(model(["@db.sync.method 'drop'"]));
    expect(found).toEqual([[1, expect.stringContaining("@db.sync.method 'drop'")]]);
  });

  it("needs a table", async () => {
    const found = await diagnostics(`@db.table.appendOnly
export interface Plain {
    id: number
}
`);
    expect(found).toEqual([[1, "@db.table.appendOnly requires @db.table on the same interface"]]);
  });

  it("warns about a field only an update may set", async () => {
    const found = await diagnostics(`
@db.table 'entries'
@db.table.appendOnly
export interface Entry {
    @meta.id
    id: number
    @db.writable.update
    note?: string
}
`);
    expect(found).toEqual([[2, expect.stringContaining('Field "note"')]]);
  });
});

describe("@db.table.appendOnly on a model built without the compiler's checks", () => {
  let fx: any;
  beforeAll(async () => {
    await prepareFixtures();
    fx = await import("./fixtures/append-only.as");
  });
  const build = (type: any) => new AtscriptDbTable(type, new MockAdapter()).getMetadata();

  it("holds the kind of the table; an interface that extends it is no such table", () => {
    expect(build(fx.AoEntry).insertOnlyBy).toBe("db.table.appendOnly");
    expect(build(fx.AoEntryCopy).insertOnlyBy).toBeUndefined();
  });

  it("refuses a referential action, 'drop' and a time series", () => {
    for (const type of [fx.AoCascaded, fx.AoDropped, fx.AoSeries]) {
      type.metadata.set("db.table.appendOnly", true);
    }
    fx.AoSeries.metadata.set("db.mongo.timeseries", true);
    expect(() => build(fx.AoCascaded)).toThrow('@db.rel.onDelete "cascade"');
    expect(() => build(fx.AoDropped)).toThrow("@db.sync.method 'drop'");
    expect(() => build(fx.AoSeries)).toThrow("@db.mongo.timeseries");
  });
});
