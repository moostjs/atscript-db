import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { describe, expect, it } from "vite-plus/test";

import dbPlugin from "../plugin";

// Where `@db.rel.FK` may sit on a table: a top-level field or a field of a
// plain nested object — never a value inside an array or a `@db.json` field.

async function errorsFor(fields: string, head = "@db.table 'nk_shops'"): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "nested-fk-"));
  writeFileSync(
    join(rootDir, "fixture.as"),
    `
@db.table 'nk_cities'
export interface NkCity {
    @meta.id
    id: number
}

${head}
export interface NkShop {
    @meta.id
    id: number
    ${fields}
}
`,
  );
  const repo = await build({ rootDir, entries: ["fixture.as"], plugins: [tsPlugin(), dbPlugin()] });
  return [...(await repo.diagnostics()).values()]
    .flat()
    .filter((m) => m.severity === 1)
    .map((m) => m.message);
}

const KEY = "@db.rel.FK\n cityId?: NkCity.id";
const ITEM = `lines?: { ${KEY} }[]`;

describe("@db.rel.FK placement", () => {
  it("is accepted inside a plain nested object, at any depth", async () => {
    expect(await errorsFor(`address?: { ${KEY} }`)).toEqual([]);
    expect(await errorsFor(`address?: { geo?: { ${KEY} } }`)).toEqual([]);
  });

  it.each([
    ["an array item", ITEM, "lines"],
    ["an object of an array item", `lines?: { site?: { ${KEY} } }[]`, "lines"],
    ["an array inside an object", `info?: { ${ITEM} }`, "lines"],
  ])("is refused inside an array: %s", async (_, fields, name) => {
    const errors = await errorsFor(fields);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      `@db.rel.FK cannot sit inside an array — the items of '${name}' are not rows`,
    );
  });

  it.each([
    ["directly", `@db.json\n data?: { ${KEY} }`],
    ["in an object of it", `@db.json\n data?: { site?: { ${KEY} } }`],
  ])("is refused inside a @db.json field: %s", async (_, fields) => {
    const errors = await errorsFor(fields);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      "@db.rel.FK cannot sit inside a @db.json field — 'data' is stored as one value",
    );
  });

  it("stays a picker marker on an interface that is no table", async () => {
    expect(await errorsFor(ITEM, "")).toEqual([]);
  });
});
