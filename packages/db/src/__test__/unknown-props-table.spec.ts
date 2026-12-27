import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import dbPlugin from "../plugin";
import { storedObjectType } from "../shared/union-shape";
import { AtscriptDbTable } from "../table/db-table";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

// An unknown key of a write is taken as a column name. The validator refuses such keys, but
// `@expect.unknownProps 'ignore'` in the model lets them pass: a client could write
// `role_name`, the column of a field it may not change.

const REFUSED = /@expect\.unknownProps 'ignore'.*'strip'.*@db\.json/s;

describe("@expect.unknownProps 'ignore' in a table", () => {
  type TProps = { props: Map<string, TAtscriptAnnotatedType> };
  let models: Record<string, TAtscriptAnnotatedType>;
  beforeAll(async () => {
    await prepareFixtures();
    models = (await import("./fixtures/unknown-props-table.as")) as never;
  });
  /** Opens the table `name` with the annotation on the object at `path`. */
  const open = (adapter: MockAdapter, name: string, ...path: string[]) => {
    let node = models[name]!;
    for (const prop of path) node = storedObjectType((node.type as TProps).props.get(prop))!;
    node.metadata.set("expect.unknownProps" as never, "ignore" as never);
    return new AtscriptDbTable(models[name] as never, adapter).fieldDescriptors;
  };

  // (an adapter that stores nested objects as they are is set up by other code)
  describe.each([
    ["columns", () => new MockAdapter()],
    ["nested objects", () => new NestedMockAdapter()],
  ])("an adapter with %s", (_kind, adapter) => {
    it.each([
      ["UpTable"],
      ["UpObject", "address"],
      ["UpNullable", "address"],
      ["UpDeep", "home", "address"],
    ])("%s %s %s is refused", (name, ...path) => {
      expect(() => open(adapter(), name, ...path)).toThrow(REFUSED);
    });

    it("is fine where the object is stored as one value, and so is 'strip' above the table", () => {
      expect(open(adapter(), "UpFine", "details").length).toBeGreaterThan(0);
    });
  });
});

describe("the same in the editor", () => {
  async function errorsOf(table: string) {
    const rootDir = mkdtempSync(join(tmpdir(), "unknown-props-"));
    const source = `
@expect.unknownProps 'ignore'
export interface Open { city: string }

${table}
`;
    writeFileSync(join(rootDir, "fixture.as"), source);
    const plugins = [tsPlugin(), dbPlugin()];
    const repo = await build({ rootDir, entries: ["fixture.as"], plugins });
    return [...(await repo.diagnostics()).values()].flat().map((m) => m.message);
  }
  const table = (field: string, above = "") => `
${above}
@db.table 'up'
export interface Up {
    @meta.id
    id: number
    ${field}
}`;
  const IGNORE = "@expect.unknownProps 'ignore'";

  it.each([
    ["the table", table("name: string", IGNORE)],
    ["an object", table(`${IGNORE}\n    address: { city: string }`)],
    ["the type of an object", table("address: Open")],
    [
      "an object in an object",
      table(`home: {\n        ${IGNORE}\n        address: { city: string }\n    }`),
    ],
  ])("%s", async (_case, source) => {
    expect(await errorsOf(source)).toEqual([expect.stringMatching(REFUSED)]);
  });

  it("not on one value, not with another choice, not without a table", async () => {
    const strip = "@expect.unknownProps 'strip'";
    expect(await errorsOf(table(`@db.json\n    address: Open\n    lines: Open[]`, strip))).toEqual(
      [],
    );
    expect(await errorsOf(`export interface Form { address: Open }`)).toEqual([]);
  });
});
