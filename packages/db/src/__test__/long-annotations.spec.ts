import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { describe, expect, it } from "vite-plus/test";

import dbPlugin from "../plugin";
import { SEARCH_PROBLEM, searchKindOf } from "../shared/search-fields";

// The db annotations that accept the `long` primitive (since 0.1.209) — and the
// ones that keep refusing it. The LSP hover reads the same allowlists.

async function errorsFor(source: string): Promise<string[]> {
  const rootDir = mkdtempSync(join(tmpdir(), "long-annotations-"));
  writeFileSync(join(rootDir, "fixture.as"), source);
  const repo = await build({
    rootDir,
    entries: ["fixture.as"],
    plugins: [tsPlugin(), dbPlugin()],
  });
  const diagnostics = await repo.diagnostics();
  return [...diagnostics.values()]
    .flat()
    .filter((message) => message.severity === 1)
    .map((message) => message.message);
}

const table = (fields: string) => `
@db.table 'la_items'
export interface LaItem {
    @meta.id
    id: number.int

    amount: long

${fields}
}
`;

const view = (fieldAnnotation: string, fieldType: string) => `${table("")}
@db.view 'la_totals'
@db.view.for LaItem
export interface LaTotals {
    id: LaItem.id

    ${fieldAnnotation}
    total: ${fieldType}
}
`;

describe("annotations on a long field", () => {
  // Why: Q3 — a Java `Long id` model is the main cross-language case; a long increment is allowed.
  it("@db.default.increment accepts a long key", async () => {
    const errors = await errorsFor(`
@db.table 'la_keys'
export interface LaKey {
    @meta.id
    @db.default.increment
    id: long
}
`);
    expect(errors).toEqual([]);
  });

  it("@db.column.measure accepts a long", async () => {
    expect(await errorsFor(table("    @db.column.measure\n    qty: long"))).toEqual([]);
  });

  it("@db.unit accepts a long quantity", async () => {
    expect(await errorsFor(table("    @db.unit 'b'\n    bytes: long"))).toEqual([]);
  });

  // Why: the sum of a long is an exact long; its average is fractional — declare it a decimal.
  it("@db.agg.sum accepts a long view field; @db.agg.avg keeps refusing one", async () => {
    expect(await errorsFor(view('@db.agg.sum "amount"', "long"))).toEqual([]);
    expect(await errorsFor(view('@db.agg.avg "amount"', "decimal"))).toEqual([]);
    const avg = await errorsFor(view('@db.agg.avg "amount"', "long"));
    expect(avg.some((m) => m.includes("@db.agg.avg"))).toBe(true);
  });

  // Why: a fixed scale is a decimal storage hint — a long has none.
  it("@db.column.precision keeps refusing a long", async () => {
    const errors = await errorsFor(table("    @db.column.precision 10, 2\n    qty: long"));
    expect(errors.some((m) => m.includes("@db.column.precision"))).toBe(true);
  });

  // Why: a long is no JS-number integer search member (filed) — the refusal names the kind.
  it("@db.column.searchable refuses a long with its own reason", async () => {
    expect(searchKindOf({ base: "long" })).toEqual({ problem: SEARCH_PROBLEM.long });
    const errors = await errorsFor(table("    @db.column.searchable\n    code: long"));
    expect(errors.some((m) => m.includes(SEARCH_PROBLEM.long))).toBe(true);
  });
});
