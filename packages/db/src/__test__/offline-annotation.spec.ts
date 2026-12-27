import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { describe, expect, it } from "vite-plus/test";

import dbPlugin from "../plugin";

async function diagnostics(source: string): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "offline-"));
  writeFileSync(join(rootDir, "m.as"), source);
  const repo = await build({ rootDir, entries: ["m.as"], plugins: [tsPlugin(), dbPlugin()] });
  return [...(await repo.diagnostics()).values()].flat().map((m) => m.message);
}

const model = (annotation: string, fields: string) => `
@db.table 'products'
${annotation}
export interface Product {
    ${fields}
}
`;
const KEY = "@meta.id\n    id: number";

describe("@db.http.offline, compiled", () => {
  it.each(["@db.http.offline", "@db.http.offline 'all'"])("takes %s", async (annotation) => {
    expect(await diagnostics(model(annotation, `${KEY}\n    name: string`))).toEqual([]);
  });

  it("refuses any other argument, once", async () => {
    const found = await diagnostics(model("@db.http.offline 'some'", KEY));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("must be one of [all]");
  });

  it("'all' needs a primary key, the seen rows do not", async () => {
    expect(await diagnostics(model("@db.http.offline", "name: string"))).toEqual([]);
    const found = await diagnostics(model("@db.http.offline 'all'", "name: string"));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("needs a primary key: put @meta.id");
  });

  it("an inherited primary key counts", async () => {
    const source = `
export interface Base {
    ${KEY}
}
@db.table 'products'
@db.http.offline 'all'
export interface Product extends Base {
    name: string
}
`;
    expect(await diagnostics(source)).toEqual([]);
  });

  // Why: an encrypted field leaves the server in plain text and would lie so on the device
  it("refuses a table with an encrypted field, a nested and an inherited one too", async () => {
    const secret = "@db.encrypted\n    secret: string";
    for (const annotation of ["@db.http.offline", "@db.http.offline 'all'"]) {
      const found = await diagnostics(model(annotation, `${KEY}\n    ${secret}`));
      expect(found).toHaveLength(1);
      expect(found[0]).toContain('would keep "secret" on the device in plain text');
    }
    const nested = await diagnostics(
      model("@db.http.offline", `${KEY}\n    owner: {\n    ${secret}\n    }`),
    );
    expect(nested[0]).toContain('"owner.secret"');
    const inherited = await diagnostics(`
export interface Base {
    ${secret}
}
@db.table 'products'
@db.http.offline
export interface Product extends Base {
    ${KEY}
}
`);
    expect(inherited[0]).toContain('"secret"');
  });

  it("refuses a view that reads an encrypted field", async () => {
    const found = await diagnostics(`
@db.table 'products'
export interface Product {
    ${KEY}
    @db.encrypted
    secret: string
}
@db.view 'product_list'
@db.view.for Product
@db.http.offline
export interface ProductList {
    id: Product.id
    hidden: Product.secret
}
`);
    expect(found.join("\n")).toContain('would keep "hidden" on the device in plain text');
  });
});
