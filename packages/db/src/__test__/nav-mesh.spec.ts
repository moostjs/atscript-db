import { describe, it, expect, beforeAll } from "vite-plus/test";

import { metaSerializeOptions, serializeMetaType } from "../meta/serialize";
import { isNavRelation } from "../shared/nav-relation";
import { DbSpace } from "../table/db-space";
import { MockAdapter, NestedMockAdapter, prepareFixtures } from "./test-utils";

// A table's flatten stops at its navigation properties (since 0.1.198): the
// nav field is listed, the target's paths belong to the target table. On a
// mesh of related tables the transitive flatten grows exponentially (one
// table of this 20-table mesh: ~540k paths); with the stop every table lists
// its own paths only, and its `/meta` type grows with the number of related
// tables, not with the paths through them.

let fx: Record<string, any>;
let tables: any[];

beforeAll(async () => {
  await prepareFixtures();
  fx = await import("./fixtures/nav-mesh.as");
  tables = Object.values(fx).filter((v) => v?.__is_atscript_annotated_type);
});

/** The flat-map keys of a mesh table: its own props, `info.code`, nothing below a nav. */
function ownKeys(type: any): string[] {
  const keys = [""];
  for (const key of type.type.props.keys()) {
    keys.push(key);
    if (key === "info") keys.push("info.code");
  }
  return keys.toSorted();
}

describe("a mesh of related tables", () => {
  for (const [family, Adapter] of [
    ["relational", MockAdapter],
    ["document", NestedMockAdapter],
  ] as const) {
    it(`${family}: each table's flatMap is its own paths plus its nav fields`, () => {
      expect(tables).toHaveLength(30);
      const space = new DbSpace(() => new Adapter());
      const started = performance.now();
      let paths = 0;
      for (const type of tables) {
        const table = space.getTable(type);
        expect([...table.flatMap.keys()].toSorted(), type.id).toEqual(ownKeys(type));
        const navs = [...type.type.props].filter(([, prop]: any) => isNavRelation(prop));
        expect([...table.navFields].toSorted(), type.id).toEqual(
          navs.map(([k]) => k as string).toSorted(),
        );
        paths += table.flatMap.size;
      }
      expect(paths).toBeLessThan(300);
      // ~2 ms measured; the transitive flatten took seconds and gigabytes
      expect(performance.now() - started).toBeLessThan(5000);
    });
  }

  it("the /meta type of a mesh table stays small", () => {
    const json = JSON.stringify(serializeMetaType(fx.Mesh0, metaSerializeOptions()));
    // ~26 KB measured: about 1.3 KB per related table (linear in the mesh)
    expect(json.length).toBeLessThan(64 * 1024);
  });
});
