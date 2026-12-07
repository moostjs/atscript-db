import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, isAnnotationSpec } from "@atscript/core";
import type { TAnnotationsTree } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { describe, expect, it } from "vite-plus/test";

import dbPlugin from "../plugin";
import { dbColumnAnnotations } from "../plugin/annotations/column";

// Compile-time diagnostics of `@db.column.searchable` / `@db.index.fulltext`
// on string and integer fields (since 0.1.150).

async function diagnosticsFor(
  source: string,
): Promise<Array<{ message: string; severity: number }>> {
  const rootDir = mkdtempSync(join(tmpdir(), "numeric-search-annotations-"));
  writeFileSync(join(rootDir, "fixture.as"), source);
  const repo = await build({
    rootDir,
    entries: ["fixture.as"],
    plugins: [tsPlugin(), dbPlugin()],
  });
  const diagnostics = await repo.diagnostics();
  return [...diagnostics.values()]
    .flat()
    .map((message) => ({ message: message.message, severity: message.severity }));
}

/** A table whose `field` lines are verbatim; `id` is an integer primary key. */
const table = (field: string, extra = "") => `
@db.table 'nsa_items'
export interface NsaItem {
    @meta.id
    id: number.int
${extra}
${field}
}
`;

const searchable = (decl: string) => table(`    @db.column.searchable\n    ${decl}`);
const fulltext = (decl: string, indexAnn = "    @db.index.plain") =>
  table(`    @db.index.fulltext 'ft'\n${indexAnn}\n    ${decl}`);

const prefixed = (decl: string) => table(`    @db.column.searchable 'prefix'\n    ${decl}`);

/** The refusal of `'prefix'` on a field that is not an integer. */
const notInteger = (name: string) =>
  `@db.column.searchable 'prefix' on "${name}" is not an integer — a string field matches the term as a substring (drop 'prefix')`;

const errors = async (source: string) =>
  (await diagnosticsFor(source)).filter((m) => m.severity === 1).map((m) => m.message);

describe("@db.column.searchable — string and integer fields", () => {
  it.each([
    "title: string",
    "n: number.int",
    "n: number.int.int32",
    "n: number.int.uint8",
    "n: number.int.int64",
    "@expect.int\n    n: number",
  ])("accepts %s", async (decl) => {
    expect(await errors(searchable(decl))).toEqual([]);
  });

  it("accepts @db.default.increment on a number", async () => {
    expect(await errors(searchable("@db.default.increment\n    n: number"))).toEqual([]);
  });

  it.each([
    ["price: number", /"price" is a floating-point number — declare it number\.int/],
    ["price: number.double", /"price" is a floating-point number/],
    ["at: number.timestamp", /"at" is a timestamp — filter it by range instead/],
    ["at: number.timestamp.created", /"at" is a timestamp — filter it by range instead/],
    [
      "@db.default.now\n    at: number.int",
      /"at" is a timestamp \(@db\.default\.now\) — filter it by range instead/,
    ],
    [
      "@db.column.precision 10, 2\n    n: number.int",
      /"n" has @db\.column\.precision \(stored as a decimal\)/,
    ],
    ["price: decimal", /"price" is a decimal/],
    ["flag: boolean", /"flag" is a boolean/],
  ])("refuses %s", async (decl, message) => {
    const found = await errors(searchable(decl));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^@db\.column\.searchable needs a string or an integer field — /);
    expect(found[0]).toMatch(message);
  });
});

describe("@db.column.searchable 'prefix' — integer fields only", () => {
  // Why: a decimal prefix exists on every integer form the search rule accepts.
  it.each([
    "n: number.int",
    "n: number.int.int16",
    "n: number.int.uint32",
    "@expect.int\n    n: number",
    "@expect.min 10000\n    @expect.max 39999\n    n: number.int",
    "@db.default.increment\n    n: number",
  ])("accepts %s", async (decl) => {
    expect(await errors(prefixed(decl))).toEqual([]);
  });

  // Why: a string is matched as a substring — 'prefix' there is a mistake, said at compile time.
  it("refuses a string field", async () => {
    expect(await errors(prefixed("title: string"))).toEqual([notInteger("title")]);
  });

  // Why: a prefix range is a $gte/$lte pair — over an array two different elements can meet it.
  const inArray = `@db.column.searchable 'prefix' on "code" is an array or sits inside one — a prefix range is a $gte/$lte pair, which two different elements of the array can meet`;

  it("refuses a field inside an array of objects", async () => {
    const source = table(`    items: {
        @db.column.searchable 'prefix'
        code: number.int
    }[]`);
    expect(await errors(source)).toEqual([inArray]);
  });

  it("refuses a field inside an object nested in an array", async () => {
    const source = table(`    items: {
        detail: {
            @db.column.searchable 'prefix'
            code: number.int
        }
    }[]`);
    expect(await errors(source)).toEqual([inArray]);
  });

  it.each(["code: number.int[]", "code: (number.int)[]"])(
    "refuses an array of integers: %s",
    async (decl) => {
      expect(await errors(prefixed(decl))).toEqual([inArray]);
    },
  );

  it("accepts an integer in a nested object outside arrays", async () => {
    const source = table(`    detail: {
        @db.column.searchable 'prefix'
        code: number.int
    }`);
    expect(await errors(source)).toEqual([]);
  });

  // Why: a float is refused by the base rule, once — 'prefix' adds no second error.
  it("refuses a float with the base rule's message", async () => {
    const found = await errors(prefixed("price: number"));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /^@db\.column\.searchable needs a string or an integer field — "price" is a floating-point number/,
    );
  });

  // Why: a view column takes 'prefix' under the rules of its other @db.column.searchable columns.
  it("applies to view columns by the column's type", async () => {
    const source = `
@db.table 'nsa_codes_src'
export interface NsaCodeSrc {
    @meta.id
    id: number.int
    code: number.int
    title: string
}

@db.view 'nsa_codes_view'
@db.view.for NsaCodeSrc
export interface NsaCodeView {
    @meta.id
    id: NsaCodeSrc.id
    @db.column.searchable 'prefix'
    code: NsaCodeSrc.code
    @db.column.searchable 'prefix'
    title: NsaCodeSrc.title
}
`;
    expect(await errors(source)).toEqual([notInteger("title")]);
  });

  // Why: the argument is a closed list — the generic `values` check refuses anything else.
  it("refuses an unknown value", async () => {
    const found = await errors(table("    @db.column.searchable 'exact'\n    n: number.int"));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/must be one of \[prefix\]/);
  });

  // Why: the hover / completion text is the user documentation of the argument.
  it("documents 'prefix' in the hover of the annotation and of its argument", () => {
    const spec = (dbColumnAnnotations.column as TAnnotationsTree).searchable;
    expect(isAnnotationSpec(spec)).toBe(true);
    if (!isAnnotationSpec(spec)) return;
    expect(spec.arguments.map((a) => [a.name, a.optional, a.values])).toEqual([
      ["match", true, ["prefix"]],
    ]);
    const hover = spec.renderDocs("@db.column.searchable");
    expect(hover).toContain("`match?: string`");
    expect(hover).toContain('**`"prefix"`** (integer columns only)');
    expect(hover).toContain('@db.column.searchable "prefix"');
    expect(spec.renderDocs(0)).toContain("Values:\nprefix");
  });
});

describe("@db.index.fulltext — string and integer fields", () => {
  it("accepts a string member", async () => {
    expect(await errors(table("    @db.index.fulltext 'ft'\n    title: string"))).toEqual([]);
  });

  it.each([
    ["price: number", /"price" is a floating-point number/],
    ["at: number.timestamp", /"at" is a timestamp/],
    ["price: decimal", /"price" is a decimal/],
    ["flag: boolean", /"flag" is a boolean/],
  ])("refuses %s", async (decl, message) => {
    const found = await errors(fulltext(decl));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^@db\.index\.fulltext needs a string or an integer field — /);
    expect(found[0]).toMatch(message);
  });

  it("accepts an index-backed integer member", async () => {
    expect(await errors(fulltext("n: number.int", "    @db.index.plain"))).toEqual([]);
    expect(await errors(fulltext("n: number.int", "    @db.index.unique"))).toEqual([]);
    expect(await errors(fulltext("n: number.int", "    @db.index.plain 'grp'"))).toEqual([]);
  });

  it("accepts the first @meta.id and _id as integer members", async () => {
    const onId = `
@db.table 'nsa_ids'
export interface NsaId {
    @meta.id
    @db.index.fulltext 'ft'
    id: number.int
}
`;
    expect(await errors(onId)).toEqual([]);
    const onUnderscoreId = `
@db.table 'nsa_underscore'
export interface NsaUnderscore {
    @db.index.fulltext 'ft'
    _id: number.int
}
`;
    expect(await errors(onUnderscoreId)).toEqual([]);
  });

  it("refuses an integer member without an index", async () => {
    const found = await errors(table("    @db.index.fulltext 'ft'\n    n: number.int"));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/"n" needs an index for its number match/);
  });

  it("refuses an integer that is not the first member of its composite index", async () => {
    const source = table(
      "    @db.index.fulltext 'ft'\n    @db.index.plain 'grp'\n    n: number.int",
      "    @db.index.plain 'grp'\n    first: string",
    );
    const found = await errors(source);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/"n" needs an index/);
  });

  it("refuses a second @meta.id as the only backing", async () => {
    const source = `
@db.table 'nsa_composite'
export interface NsaComposite {
    @meta.id
    a: number.int
    @meta.id
    @db.index.fulltext 'ft'
    b: number.int
}
`;
    const found = await errors(source);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/"b" needs an index/);
  });

  it("refuses an inline nested object's @meta.id as backing (no key of the row)", async () => {
    const source = table(`    nested: {
        @meta.id
        @db.index.fulltext 'ft'
        n: number.int
    }`);
    const found = await errors(source);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/"n" needs an index/);
  });

  it("warns that a weight on an integer member is ignored", async () => {
    const all = await diagnosticsFor(
      table("    @db.index.fulltext 'ft', 5\n    @db.index.plain\n    n: number.int"),
    );
    expect(all.filter((m) => m.severity === 1)).toEqual([]);
    expect(all.filter((m) => m.severity === 2).map((m) => m.message)).toEqual([
      expect.stringMatching(/weight is ignored on an integer member/),
    ]);
  });
});

describe("`T | null` fields — a nullable T is a T", () => {
  // Why: the runtime reads the one value member of `T | null` — written, in parentheses, or
  // behind an alias.
  it.each([
    "n: number.int | null",
    "n: number.int.int16 | null",
    "n: (number.int | null)",
    "@expect.int\n    n: number | null",
    "n: NullableCode",
  ])("'prefix' accepts %s", async (decl) => {
    const alias = "type NullableCode = number.int | null\n";
    expect(await errors(alias + prefixed(decl))).toEqual([]);
  });

  it("'prefix' accepts a view column over a `number.int | null` field", async () => {
    const source = `
@db.table 'nsa_nullable_src'
export interface NsaNullableSrc {
    @meta.id
    id: number.int
    code: number.int | null
}

@db.view 'nsa_nullable_view'
@db.view.for NsaNullableSrc
export interface NsaNullableView {
    @meta.id
    id: NsaNullableSrc.id
    @db.column.searchable 'prefix'
    code: NsaNullableSrc.code
}
`;
    expect(await errors(source)).toEqual([]);
  });

  // Why: `number | null` is a float like `number` — refused with the same message.
  it("refuses a float `number | null` like `number`", async () => {
    const plain = await errors(searchable("price: number"));
    expect(await errors(searchable("price: number | null"))).toEqual(plain);
    expect(plain).toHaveLength(1);
  });

  it("`string | null` stays text: searchable, not 'prefix'", async () => {
    expect(await errors(searchable("title: string | null"))).toEqual([]);
    expect(await errors(prefixed("title: string | null"))).toEqual([notInteger("title")]);
  });

  // Why: only a sole value member unwraps — a union of two value types keeps today's treatment.
  it("a union of two value types is left alone", async () => {
    expect(await errors(searchable("n: number.int | string"))).toEqual([]);
    expect(await errors(prefixed("n: number.int | string"))).toEqual([notInteger("n")]);
  });

  // Why: a nullable integer fulltext member is an integer member — the index-backing rule applies.
  it("@db.index.fulltext: `number.int | null` is an integer member", async () => {
    expect(await errors(fulltext("n: number.int | null"))).toEqual([]);
    const found = await errors(table("    @db.index.fulltext 'ft'\n    n: number.int | null"));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/"n" needs an index for its number match/);
  });
});

describe("@db.writeOnly cannot be searchable", () => {
  it("refuses @db.index.fulltext on a write-only field", async () => {
    const out = await errors(
      table("    @db.writeOnly\n    @db.index.fulltext 'ft'\n    s: string"),
    );
    expect(out.some((m) => /@db\.writeOnly cannot coexist with @db\.index\.fulltext/.test(m))).toBe(
      true,
    );
  });

  it("refuses @db.column.searchable on a write-only field", async () => {
    const out = await errors(searchable("@db.writeOnly\n    s: string"));
    expect(
      out.some((m) => /@db\.writeOnly cannot coexist with @db\.column\.searchable/.test(m)),
    ).toBe(true);
  });

  it("accepts a write-only field without search annotations", async () => {
    expect(await errors(table("    @db.writeOnly\n    s: string"))).toEqual([]);
  });
});
