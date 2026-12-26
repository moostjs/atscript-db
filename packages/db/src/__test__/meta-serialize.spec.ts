import { readFileSync, existsSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, it, expect, beforeAll } from "vite-plus/test";
import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import { metaSerializeOptions, resolveProp, resolveTerminalRef, serializeMetaType } from "../meta";
import { prepareFixtures } from "./test-utils";

// The type `/meta` serves (since 0.1.197 in the core, `@atscript/db/meta`):
// the annotation whitelist and terminal references, browser-safe.

let ms: Record<string, any>;

beforeAll(async () => {
  await prepareFixtures();
  ms = await import("./fixtures/meta-serialize.as");
  // Simulate the dictionary controller having stamped its public path.
  ms.MsDict.metadata.set("db.http.path", "/dicts");
});

const propOf = (type: TAtscriptAnnotatedType, name: string) => resolveProp(type, name)!;

describe("serializeMetaType", () => {
  it("keeps meta.* and the client-facing db.* keys, strips storage db.* keys", () => {
    const s = serializeMetaType(ms.MsIssue) as any;
    expect(s.metadata["db.table"]).toBeUndefined();
    expect(s.type.props.id.metadata["meta.id"]).toBe(true);
    expect(s.type.props.title.metadata["meta.label"]).toBe("Title");
    expect(s.type.props.title.metadata["db.column"]).toBeUndefined();
    expect(s.type.props.secret.metadata["db.writeOnly"]).toBe(true);
    // a direct FK: shallow ref carrying the target's db.http.path
    expect(s.type.props.code.ref).toMatchObject({ field: "code", type: { id: "MsDict" } });
    expect(s.type.props.code.ref.type.props).toBeUndefined();
    expect(s.type.props.code.ref.type.metadata["db.http.path"]).toBe("/dicts");
    expect(metaSerializeOptions().refDepth).toBe(0.5);
  });

  it("re-points a reference chain to its terminal field and inherits the FK marker", () => {
    const code = (serializeMetaType(ms.MsIssueView) as any).type.props.code;
    expect(code.ref).toMatchObject({ field: "code", type: { id: "MsDict" } });
    expect(code.ref.type.metadata["db.http.path"]).toBe("/dicts");
    expect(code.metadata["db.rel.FK"]).toBe(true);
    // the runtime type is never mutated
    expect(propOf(ms.MsIssueView, "code").metadata.has("db.rel.FK")).toBe(false);
  });
});

// WHY: a client that shows totals offers these fields only; `groupable` in
// `fields` is true for ids too on a table without marks.
it("serves the dimension and measure marks", async () => {
  const { BucketStrict } = await import("./fixtures/bucket-events.as");
  const { props } = (serializeMetaType(BucketStrict) as any).type;
  expect(props.openedAt.metadata["db.column.dimension"]).toBe(true);
  expect(props.points.metadata["db.column.measure"]).toBe(true);
});

describe("resolveTerminalRef", () => {
  it("walks the chain to the terminal prop and reports FK inheritance", () => {
    const t = resolveTerminalRef(propOf(ms.MsIssueView, "code"))!;
    expect(t.type).toBe(ms.MsDict);
    expect(t.field).toBe("code");
    expect(t.fk).toBe(true);
    expect(resolveTerminalRef(propOf(ms.MsDeep, "x"))).toMatchObject({
      type: ms.MsDict,
      field: "code",
      fk: true,
    });
    expect(resolveTerminalRef(propOf(ms.MsPlain, "note"))).toMatchObject({
      type: ms.MsIssue,
      field: "title",
      fk: false,
    });
    expect(resolveTerminalRef(propOf(ms.MsSelf, "parentId"))).toMatchObject({
      type: ms.MsSelf,
      field: "id",
      fk: true,
    });
  });
});

describe("browser-safe entries", () => {
  const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // `import` / `export … from` statements; `import type` / `export type` are erased.
  const IMPORT = /^(?:import|export)(\s+type)?\s+(?:[\w*{}\s,$]+?\s+from\s+)?["']([^"']+)["']/gm;

  /** Every module reached from `entry` by runtime imports, and the packages it names. */
  function walk(entry: string): { files: string[]; packages: string[] } {
    const files = new Set<string>();
    const packages = new Set<string>();
    const visit = (file: string) => {
      if (files.has(file)) return;
      files.add(file);
      for (const [, typeOnly, spec] of readFileSync(file, "utf8").matchAll(IMPORT)) {
        if (typeOnly) continue;
        if (!spec.startsWith(".")) {
          packages.add(spec);
          continue;
        }
        const base = path.resolve(path.dirname(file), spec);
        visit(existsSync(`${base}.ts`) ? `${base}.ts` : path.join(base, "index.ts"));
      }
    };
    visit(path.join(SRC, entry));
    return { files: [...files].map((f) => path.relative(SRC, f)), packages: [...packages] };
  }

  it.each(["meta.ts", "validator.ts"])("%s reaches no Node built-in, adapter or table", (entry) => {
    const { files, packages } = walk(entry);
    const builtins = new Set(builtinModules);
    expect(packages.filter((p) => p.startsWith("node:") || builtins.has(p))).toEqual([]);
    expect(files.filter((f) => f === "base-adapter.ts" || f.startsWith("table/"))).toEqual([]);
    expect(files.length).toBeGreaterThan(1);
  });
});
