import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AtscriptDoc, build, getQueryScope, getValueCandidates } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { describe, expect, it } from "vite-plus/test";

import dbPlugin from "../plugin";
import { annotationTarget, effectiveAnnotations } from "../shared/annotation-utils";

// A db annotation on a top-level field is checked on the field it ends up on,
// in the type it ends up in, whether it is written on the field or in an
// `annotate` block (since 0.1.194): `annotate T { … }` writes into T,
// `annotate T as U { … }` into U — a copy of T that answers to T's name —, and
// a block over the copy (`annotate U { … }`, since 0.1.214) into U too. Same
// checks, same messages and severities; the error sits on the annotation as
// written. A nested entry is applied but not checked.

interface TDiagnostic {
  file: string;
  line: number;
  severity: number | undefined;
  message: string;
}

/** Builds `files` (name → source) in a fresh dir: the repo, and the document of a file by name. */
async function buildFiles(files: Record<string, string>) {
  const rootDir = mkdtempSync(join(tmpdir(), "annotate-block-"));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(rootDir, name), source);
  const repo = await build({
    rootDir,
    entries: Object.keys(files),
    plugins: [tsPlugin(), dbPlugin()],
  });
  return { repo, doc: (name: string) => repo.getDoc(`file://${join(rootDir, name)}`)! };
}

/** Diagnostics of several files: the file, the (0-based) line, the severity and the message of each. */
async function diagnosticsIn(files: Record<string, string>): Promise<TDiagnostic[]> {
  const { repo } = await buildFiles(files);
  return [...(await repo.diagnostics()).entries()].flatMap(([uri, messages]) =>
    messages.map((m) => ({
      file: uri.slice(uri.lastIndexOf("/") + 1),
      line: m.range.start.line,
      severity: m.severity,
      message: m.message,
    })),
  );
}

/** Sorted names of the effective annotations of the node `doc`'s `@name` is checked on (its landed copy, in a block). */
function effectiveNamesAt(doc: AtscriptDoc, name: string, opts?: { type?: boolean }): string[] {
  const field = annotationTarget(doc.annotations.find((a) => a.name === name)!.token, doc)!;
  return effectiveAnnotations(field, doc, opts)
    .map((a) => a.name)
    .toSorted();
}

/**
 * The four placements of the annotations `source` marks on one top-level
 * field (`@@ @a | @b 'x' @@ field: Type` — the annotations, then the field):
 * written on the field; in `annotate <type> { … }`; in `annotate <type> as
 * <type>Copy { … }`; in `annotate <type>Copy { … }` over an empty copy.
 * `lines`: the lines of the annotations in the blocks (in the last one, one
 * line further down).
 */
function placements(source: string, type: string) {
  const marker = /^([ \t]*)@@ (.*?) @@ (\S+?)([?:].*)$/m.exec(source);
  expect(marker, "a marked field").not.toBeNull();
  const [whole, indent, written, field, rest] = marker!;
  const annotations = written.split(" | ");
  const inline = source.replace(
    whole,
    [...annotations, field + rest].map((line) => indent + line).join("\n"),
  );
  const bare = source.replace(whole, indent + field + rest);
  const entry = [...annotations, field].map((line) => `    ${line}`).join("\n");
  const first = bare.split("\n").length + 1;
  return {
    inline,
    mutating: `${bare}\nannotate ${type} {\n${entry}\n}\n`,
    alias: `${bare}\nexport annotate ${type} as ${type}Copy {\n${entry}\n}\n`,
    overCopy: `${bare}\nexport annotate ${type} as ${type}Copy {}\nannotate ${type}Copy {\n${entry}\n}\n`,
    lines: annotations.map((_, i) => first + i),
  };
}

/** Severity and message of each diagnostic. */
function shape(list: TDiagnostic[]): string[] {
  return list.map((d) => `[${d.severity}] ${d.message}`);
}

/** Diagnostics of each placement: severity + message, and the lines they sit on in the blocks. */
async function diagnosticsOfPlacements(source: string, type: string) {
  const p = placements(source, type);
  const [inline, mutating, alias, overCopy] = await Promise.all(
    [p.inline, p.mutating, p.alias, p.overCopy].map((text) =>
      diagnosticsIn({ "fixture.as": text }),
    ),
  );
  return {
    inline: shape(inline),
    mutating: shape(mutating),
    alias: shape(alias),
    overCopy: shape(overCopy),
    blockLines: [...mutating, ...alias].map((d) => d.line).concat(overCopy.map((d) => d.line - 1)),
    lines: p.lines,
  };
}

const USER = `
@db.table 'ab_users'
export interface User {
    @meta.id
    id: string
    name: string
}
`;

/** `[case, annotated type, source]` — the annotation is valid. */
const ACCEPTED: Array<[string, string, string]> = [
  [
    "@db.rel.to with its foreign key on the table",
    "Post",
    `${USER}
@db.table 'ab_posts'
export interface Post {
    @meta.id
    id: string
    @db.rel.FK
    authorId: User.id
    @@ @db.rel.to @@ author?: User
}`,
  ],
  [
    "@db.rel.from with the target's foreign key pointing back",
    "Author",
    `
@db.table 'ab_authors'
export interface Author {
    @meta.id
    id: string
    @@ @db.rel.from @@ books: Book[]
}
@db.table 'ab_books'
export interface Book {
    @meta.id
    id: string
    @db.rel.FK
    authorId: Author.id
}`,
  ],
  [
    "@db.rel.via over a junction table",
    "Post",
    `
@db.table 'ab_posts'
export interface Post {
    @meta.id
    id: string
    @@ @db.rel.via PostTag @@ tags: Tag[]
}
@db.table 'ab_tags'
export interface Tag {
    @meta.id
    id: string
}
@db.table 'ab_post_tags'
export interface PostTag {
    @meta.id
    id: string
    @db.rel.FK
    postId: Post.id
    @db.rel.FK
    tagId: Tag.id
}`,
  ],
  [
    "@db.column.sortable on a manual-sort table",
    "Post",
    `
@db.table 'ab_posts'
@db.table.sortable 'manual'
export interface Post {
    @meta.id
    id: string
    @@ @db.column.sortable @@ title: string
}`,
  ],
  [
    "@db.column.derived reading the table's own @db.json field",
    "Order",
    `
@db.table 'ab_orders'
export interface Order {
    @meta.id
    id: string
    @db.json
    payload: { customer: { id: string } }
    @@ @db.column.derived @@ customerId: Order.payload.customer.id
}`,
  ],
  [
    "@db.compute over the view's fields",
    "OrderStats",
    `
@db.table 'ab_orders'
export interface Order {
    @meta.id
    id: string
    amount: number
    status: string
    // what the bare view (left by \`annotate … as\`) reads under the same name
    doubled: number
}
@db.view.for Order
export interface OrderStats {
    status: Order.status
    @db.agg.sum 'amount'
    total: number
    @@ @db.compute \`total * 2\` @@ doubled: number
}`,
  ],
];

/** `[case, annotated type, source]` — the annotation is refused. */
const REFUSED: Array<[string, string, string]> = [
  [
    "@db.rel.to without a foreign key",
    "Post",
    `${USER}
@db.table 'ab_posts'
export interface Post {
    @meta.id
    id: string
    authorId: User.id
    @@ @db.rel.to @@ author?: User
}`,
  ],
  [
    "@db.rel.FK on a scalar field",
    "Post",
    `
@db.table 'ab_posts'
export interface Post {
    @meta.id
    id: string
    @@ @db.rel.FK @@ authorId: string
}`,
  ],
  [
    "@db.rel.filterable on a field that is no relation",
    "Post",
    `
@db.table 'ab_posts'
export interface Post {
    @meta.id
    id: string
    @@ @db.rel.filterable @@ title: string
}`,
  ],
  [
    '@db.rel.onDelete "setNull" on a required foreign key',
    "Post",
    `${USER}
@db.table 'ab_posts'
export interface Post {
    @meta.id
    id: string
    @db.rel.FK
    @@ @db.rel.onDelete "setNull" @@ authorId: User.id
}`,
  ],
  [
    "@db.column.sortable outside a table",
    "Post",
    `
export interface Post {
    @meta.id
    id: string
    @@ @db.column.sortable @@ title: string
}`,
  ],
  [
    "@db.column.version on a string",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    @@ @db.column.version @@ version: string
}`,
  ],
  [
    "@db.column.version.exempt on a table without a version column",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    @@ @db.column.version.exempt @@ score: number
}`,
  ],
  [
    "@db.onUpdate.inc on an optional float",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    @@ @db.onUpdate.inc @@ revision?: number
}`,
  ],
  // WHY: the rules that read the field a top-level-only annotation sits on were skipped in a block over an `annotate … as` copy (it landed nowhere) — every placement must refuse alike.
  [
    "@db.writable.create on the primary key",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    @@ @db.writable.create @@ id: string
}`,
  ],
  [
    "@db.column.derived on a view's field",
    "OrderStats",
    `
@db.table 'ab_orders'
export interface Order {
    @meta.id
    id: string
    status: string
}
@db.view.for Order
export interface OrderStats {
    @@ @db.column.derived @@ status: Order.status
}`,
  ],
  [
    "@db.compute.host on a table's field",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    @@ @db.compute.host @@ label?: string
}`,
  ],
  [
    "@db.compute on a table's field",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    amount: number
    @@ @db.compute \`amount * 2\` @@ doubled: number
}`,
  ],
  // WHY: an entry of a block on a type that is no interface lands on no table's field — the top-level-only annotations refuse it like one written there, never leave it unchecked (since 0.1.214).
  [
    "@db.writable.create on a field of a type that is no interface",
    "Shape",
    `
type Shape = {
    @@ @db.writable.create @@ label: string
}`,
  ],
  [
    "@db.json on a primitive",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    @@ @db.json @@ note: string
}`,
  ],
  [
    "@db.encrypted on the primary key",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @@ @meta.id | @db.encrypted @@ id: string
}`,
  ],
  [
    "@db.column.searchable on a float",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    @@ @db.column.searchable @@ score: number
}`,
  ],
  [
    "@db.index.fulltext on an integer without an index",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    @@ @db.index.fulltext @@ refNo: number.int
}`,
  ],
  [
    "@db.sort.nulls on a required field",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    @@ @db.sort.nulls 'last' @@ score: number
}`,
  ],
  [
    "@db.amount.currency.ref naming a number",
    "Price",
    `
@db.table 'ab_prices'
export interface Price {
    @meta.id
    id: string
    currency: number
    @@ @db.amount.currency.ref 'currency' @@ amount: decimal
}`,
  ],
  [
    "@db.writeOnly on a searchable field",
    "Doc",
    `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    @db.column.searchable
    @@ @db.writeOnly @@ secret: string
}`,
  ],
  [
    "a conditional @db.agg.max on a required field",
    "OrderStats",
    `
@db.table 'ab_orders'
export interface Order {
    @meta.id
    id: string
    amount: number
    status: string
    // what the bare view (left by \`annotate … as\`) reads under the same name
    top: number
}
@db.view.for Order
export interface OrderStats {
    status: Order.status
    @@ @db.agg.max 'amount', \`Order.status = 'paid'\` @@ top: number
}`,
  ],
];

describe("db annotations in annotate blocks are checked on the field they land on", () => {
  it.each(ACCEPTED)("%s: accepted in every placement", async (_name, type, source) => {
    const result = await diagnosticsOfPlacements(source, type);
    expect(result.inline).toEqual([]);
    expect(result.mutating).toEqual([]);
    expect(result.alias).toEqual([]);
    expect(result.overCopy).toEqual([]);
  });

  it.each(REFUSED)(
    "%s: the same diagnostics in every placement, on the annotation as written",
    async (_name, type, source) => {
      const result = await diagnosticsOfPlacements(source, type);
      expect(result.inline.length).toBeGreaterThan(0);
      expect(result.mutating).toEqual(result.inline);
      expect(result.alias).toEqual(result.inline);
      // WHY: a block over an `annotate … as` copy checks the copy's field (since 0.1.214) — before, it was not checked at all.
      expect(result.overCopy).toEqual(result.inline);
      for (const line of result.blockLines) expect(result.lines).toContain(line);
    },
  );

  // WHY: a nested entry lands on no top-level field — the top-level rule refuses it (since 0.1.213), the field checks skip it.
  it("a nested entry is applied but not checked — except the top-level rule", async () => {
    const source = `
@db.table 'ab_docs'
export interface Doc {
    @meta.id
    id: string
    stats: {
        revision?: number
    }
}
annotate Doc {
    @db.onUpdate.inc
    stats.revision
}`;
    expect((await diagnosticsIn({ "fixture.as": source })).map((d) => d.message)).toEqual([
      "@db.onUpdate.inc must sit on a top-level field of the table, not inside a nested object",
    ]);
  });

  it("a nested entry's own annotations are still checked against each other", async () => {
    const source = `
@db.table 'ab_prices'
export interface Price {
    @meta.id
    id: string
    total: {
        currency: string
        amount: decimal
    }
}
annotate Price {
    @db.amount.currency 'EUR'
    @db.amount.currency.ref 'currency'
    total.amount
}`;
    expect((await diagnosticsIn({ "fixture.as": source })).map((d) => d.message)).toEqual([
      "@db.amount.currency cannot coexist with @db.amount.currency.ref on the same field — pick one form, not both",
      "@db.amount.currency.ref cannot coexist with @db.amount.currency on the same field — pick one form, not both",
    ]);
  });

  it("a block in another file checks the field in the file that declares it", async () => {
    const result = await diagnosticsIn({
      "posts.as": `${USER}
@db.table 'ab_posts'
export interface Post {
    @meta.id
    id: string
    @db.rel.FK
    authorId: User.id
    author?: User
    version?: number.int
}`,
      "extra.as": `import { Post } from './posts'

annotate Post {
    @db.rel.to
    author
    @db.column.version
    version
}`,
    });
    expect(result).toEqual([
      {
        file: "extra.as",
        line: 5,
        severity: 1,
        message:
          "@db.column.version requires a non-optional field — version columns are always populated (default 0)",
      },
    ]);
  });
});

// A check that mirrors a runtime metadata read sees a field's annotations as
// the runtime holds them (`AtscriptDoc.fieldAnnotations`, since 0.1.216): its
// own, its type's and those of every mutating `annotate` block writing into
// the field, from any file. An annotation written in such a block is checked
// against that full set too.
describe("checks see the annotations every block gives the field", () => {
  /** A table `Item` (`p19_items`) with `fields` after its key. */
  const table = (fields: string) =>
    `@db.table 'p19_items'\nexport interface Item {\n    @meta.id\n    id: string\n${fields}\n}\n`;
  /** A block on `name` imported from `./table`, with one entry. */
  const block = (entry: string, name = "Item") =>
    `import { ${name} } from './table'\n\nannotate ${name} {\n${entry}\n}\n`;
  const VIEW_SOURCE = `@db.table 'p19_orders'
export interface Order {
    @meta.id
    id: string
    a: number
    b: number
}
`;

  /** `[case, files, expected]` — the annotation another file's block gives the field is seen. */
  const CASES: Array<[string, Record<string, string>, string[]]> = [
    [
      // WHY: validateIncompatible read the field without its blocks — a second default from another file compiled.
      "@db.default.store and a block's @db.default",
      {
        "table.as": table("    @db.default.store\n    code: string"),
        "extra.as": block("    @db.default 'x'\n    code"),
      },
      ["table.as:4 @db.default.store cannot coexist with @db.default — a field has one default"],
    ],
    [
      // WHY: a block's @db.default.uuid on a version token was not seen by the token's check.
      "@db.column.version.token and a block's @db.default.uuid",
      {
        "table.as": table("    @db.column.version\n    @db.column.version.token\n    rev: string"),
        "extra.as": block("    @db.default.uuid\n    rev"),
      },
      [
        "table.as:5 @db.column.version.token cannot coexist with @db.default.uuid — a token is issued by the store",
      ],
    ],
    [
      // WHY: a merge strategy on a field a block makes @db.json never applies — the check missed the block.
      `@db.patch.strategy "merge" and a block's @db.json`,
      {
        "table.as": table("    @db.patch.strategy 'merge'\n    info: {\n        a?: string\n    }"),
        "extra.as": block("    @db.json\n    info"),
      },
      [
        'table.as:4 @db.patch.strategy "merge" cannot coexist with @db.json — a JSON column is written as one value',
      ],
    ],
    [
      // WHY: a block's @db.default on a change counter was not seen by the counter's check.
      "@db.onUpdate.inc and a block's @db.default",
      {
        "table.as": table("    @db.onUpdate.inc\n    count: number.int"),
        "extra.as": block("    @db.default 1\n    count"),
      },
      ["table.as:4 @db.onUpdate.inc cannot coexist with @db.default — the counter starts at 0"],
    ],
    [
      // WHY: isIntegerField missed a block's @expect.int — an integer counter was refused as a float.
      "@db.onUpdate.inc on a number a block makes an integer",
      {
        "table.as": table("    @db.onUpdate.inc\n    count: number"),
        "extra.as": block("    @expect.int\n    count"),
      },
      [],
    ],
    [
      // WHY: only the block's flag saw the other one — the field's own @db.writable.create compiled clean.
      "@db.writable.create and a block's @db.writable.update",
      {
        "table.as": table("    @db.writable.create\n    code?: string"),
        "extra.as": block("    @db.writable.update\n    code"),
      },
      [
        "table.as:4 @db.writable.create cannot coexist with @db.writable.update — together they leave the field no write that sets it — use neither",
        "extra.as:3 @db.writable.update cannot coexist with @db.writable.create — together they leave the field no write that sets it — use neither",
      ],
    ],
    [
      // WHY: an index a block puts on an encrypted field was not seen by @db.encrypted's check.
      "@db.encrypted and a block's @db.index.plain",
      {
        "table.as": table("    @db.encrypted\n    token?: string"),
        "extra.as": block("    @db.index.plain\n    token"),
      },
      [
        "table.as:4 @db.encrypted cannot coexist with @db.index.plain — indexes over ciphertext are meaningless",
      ],
    ],
    [
      // WHY: validateExclusiveWith missed the block's @db.unit.ref, and had no message for a block-given conflict.
      "@db.unit and a block's @db.unit.ref",
      {
        "table.as": table("    unitCode: string\n    @db.unit 'kg'\n    weight: decimal"),
        "extra.as": block("    @db.unit.ref 'unitCode'\n    weight"),
      },
      [
        "table.as:5 @db.unit cannot coexist with @db.unit.ref, which an `annotate` block gives this field — pick one form, not both",
        "extra.as:3 @db.unit.ref cannot coexist with @db.unit on the same field — pick one form, not both",
      ],
    ],
    [
      // WHY: validateExclusiveWith missed the block's @db.amount.currency.ref on a literal-currency field.
      "@db.amount.currency and a block's @db.amount.currency.ref",
      {
        "table.as": table("    cur: string\n    @db.amount.currency 'EUR'\n    price: decimal"),
        "extra.as": block("    @db.amount.currency.ref 'cur'\n    price"),
      },
      [
        "table.as:5 @db.amount.currency cannot coexist with @db.amount.currency.ref, which an `annotate` block gives this field — pick one form, not both",
        "extra.as:3 @db.amount.currency.ref cannot coexist with @db.amount.currency on the same field — pick one form, not both",
      ],
    ],
    [
      // WHY: @db.compute's exclusive rule missed a block's @db.ignore on the computed field.
      "@db.compute and a block's @db.ignore",
      {
        "table.as": `${VIEW_SOURCE}@db.view.for Order
export interface OrderView {
    a: Order.a
    b: Order.b
    @db.compute \`a + b\`
    total: number
}`,
        "extra.as": block("    @db.ignore\n    total", "OrderView"),
      },
      [
        "table.as:11 @db.compute cannot coexist with @db.ignore, which an `annotate` block gives this field — pick one form, not both",
      ],
    ],
    [
      // WHY: searchFieldVerdict missed a block's @expect.int — an integer search column was refused as a float.
      "@db.column.searchable on a number a block makes an integer",
      {
        "table.as": table("    @db.column.searchable\n    @db.index.plain\n    refNo: number"),
        "extra.as": block("    @expect.int\n    refNo"),
      },
      [],
    ],
    [
      // WHY: the fulltext member check reads searchFieldVerdict too — the block's @expect.int was missed.
      "@db.index.fulltext on a number a block makes an integer",
      {
        "table.as": table("    @db.index.fulltext\n    @db.index.plain\n    refNo: number"),
        "extra.as": block("    @expect.int\n    refNo"),
      },
      [],
    ],
    [
      // WHY: H4 of @db.compute.host missed a column annotation a block gives the host-computed field.
      "@db.compute.host and a block's @db.column.collate",
      {
        "table.as": `${VIEW_SOURCE}@db.view.for Order
export interface OrderView {
    a: Order.a
    @db.compute.host
    label?: string
}`,
        "extra.as": block("    @db.column.collate 'nocase'\n    label", "OrderView"),
      },
      [
        "table.as:10 @db.compute.host cannot coexist with @db.column.collate — a host-computed field has no column",
      ],
    ],
    [
      // WHY: a writable view's own field a block makes @db.compute was required to be optional, and read as a missing table field.
      "a writable view's field a block makes @db.compute",
      {
        "table.as": `${VIEW_SOURCE}@db.view.for Order
@db.view.writable
export interface OrderView extends Order {
    total: number
}`,
        "extra.as": block("    @db.compute `a + b`\n    total", "OrderView"),
      },
      [],
    ],
    [
      // WHY: an annotation in a block was checked against its own block only — another file's block was not seen.
      "a block's @db.default.store and another block's @db.default",
      {
        "table.as": table("    code: string"),
        "extra.as": block("    @db.default.store\n    code"),
        "more.as": block("    @db.default 'x'\n    code"),
      },
      ["extra.as:3 @db.default.store cannot coexist with @db.default — a field has one default"],
    ],
    [
      // WHY: neither block saw the other's currency form — both compiled clean.
      "a block's @db.amount.currency and another block's @db.amount.currency.ref",
      {
        "table.as": table("    cur: string\n    price: decimal"),
        "extra.as": block("    @db.amount.currency 'EUR'\n    price"),
        "more.as": block("    @db.amount.currency.ref 'cur'\n    price"),
      },
      [
        "extra.as:3 @db.amount.currency cannot coexist with @db.amount.currency.ref, which an `annotate` block gives this field — pick one form, not both",
        "more.as:3 @db.amount.currency.ref cannot coexist with @db.amount.currency, which an `annotate` block gives this field — pick one form, not both",
      ],
    ],
    [
      // WHY: @db.writeOnly read only its own field — a block's @db.column.searchable compiled clean, then TableMetadata threw at runtime.
      "@db.writeOnly and a block's @db.column.searchable",
      {
        "table.as": table("    @db.writeOnly\n    secret?: string"),
        "extra.as": block("    @db.column.searchable\n    secret"),
      },
      [
        "table.as:4 @db.writeOnly cannot coexist with @db.column.searchable — search results would reveal the sealed value",
      ],
    ],
    [
      // WHY: D8 of @db.column.derived read only its own field — a block's @db.ignore compiled clean, then threw at runtime.
      "@db.column.derived and a block's @db.ignore",
      {
        "table.as": table(
          "    @db.json\n    payload: {\n        customer: {\n            id: string\n        }\n    }\n    @db.column.derived\n    customerId: Item.payload.customer.id",
        ),
        "extra.as": block("    @db.ignore\n    customerId"),
      },
      [
        "table.as:10 @db.column.derived cannot coexist with @db.ignore — an ignored field has no column to derive",
      ],
    ],
    [
      // WHY: @db.onUpdate.now read only its own field — a block's @db.column.version was not seen.
      "@db.onUpdate.now and a block's @db.column.version",
      {
        "table.as": table("    @db.onUpdate.now\n    rev: number.int"),
        "extra.as": block("    @db.column.version\n    rev"),
      },
      [
        "table.as:4 @db.onUpdate.now cannot coexist with @db.column.version — the version column is adapter-managed",
      ],
    ],
    [
      // WHY: @db.ignore read only its own field — a block making it the primary key was not seen.
      "@db.ignore and a block's @meta.id",
      {
        "table.as": table("    @db.ignore\n    code: string"),
        "extra.as": block("    @meta.id\n    code"),
      },
      [
        "table.as:4 @db.ignore cannot coexist with @meta.id — a field cannot be both a primary key and excluded from the database",
      ],
    ],
    [
      // WHY: the reset @db.default.store was still checked against the runtime set, which holds only the block's @db.default.
      "a block resets @db.default.store and gives @db.default",
      {
        "table.as": table("    @db.default.store\n    code: string"),
        "extra.as": block("    @annotate.reset 'db.default.store'\n    @db.default 'x'\n    code"),
      },
      [],
    ],
    [
      // WHY: the reset @db.writeOnly was still checked against the block's @db.column.searchable.
      "a block resets @db.writeOnly and gives @db.column.searchable",
      {
        "table.as": table("    @db.writeOnly\n    secret?: string"),
        "extra.as": block(
          "    @annotate.reset 'db.writeOnly'\n    @db.column.searchable\n    secret",
        ),
      },
      [],
    ],
    [
      // WHY: the reset @db.ignore was still checked against the same-file block's @meta.id.
      "a same-file block resets @db.ignore and gives @meta.id",
      {
        "table.as": `${table("    @db.ignore\n    code: string")}annotate Item {
    @annotate.reset 'db.ignore'
    @meta.id
    code
}
`,
      },
      [],
    ],
    [
      // WHY: a later block resetting what an earlier one gave left the earlier block's annotation checked against the later one's.
      "a block resets the @db.default.store an earlier block gave, and gives @db.default",
      {
        "table.as": table("    code: string"),
        "a.as": `import { Item } from './table'\nexport type Marker = string\nannotate Item {\n    @db.default.store\n    code\n}\n`,
        "b.as": `import { Item } from './table'\nimport { Marker } from './a'\nexport type Code = Marker\nannotate Item {\n    @annotate.reset 'db.default.store'\n    @db.default 'x'\n    code\n}\n`,
      },
      [],
    ],
    [
      // WHY: validateExclusiveWith checked the reset @db.unit against the block's @db.unit.ref.
      "a block resets @db.unit and gives @db.unit.ref",
      {
        "table.as": table("    unitCode: string\n    @db.unit 'kg'\n    weight: decimal"),
        "extra.as": block("    @annotate.reset 'db.unit'\n    @db.unit.ref 'unitCode'\n    weight"),
      },
      [],
    ],
    [
      // WHY: H4 checked the reset @db.compute.host against the column annotation the block gives.
      "a block resets @db.compute.host and gives @db.column.collate",
      {
        "table.as": `${VIEW_SOURCE}@db.view.for Order
export interface OrderView {
    a: Order.a
    @db.compute.host
    label?: string
}`,
        "extra.as": block(
          "    @annotate.reset 'db.compute.host'\n    @db.column.collate 'nocase'\n    label",
          "OrderView",
        ),
      },
      [],
    ],
    [
      // WHY: a string @db.column.version read only its own field — the token a block gives was not seen.
      "a string @db.column.version and a block's @db.column.version.token",
      {
        "table.as": table("    @db.column.version\n    rev: string"),
        "extra.as": block("    @db.column.version.token\n    rev"),
      },
      [],
    ],
    [
      // WHY: @db.column.version.token read only its own field — the @db.column.version a block gives was not seen.
      "@db.column.version.token and a block's @db.column.version",
      {
        "table.as": table("    @db.column.version.token\n    rev: string"),
        "extra.as": block("    @db.column.version\n    rev"),
      },
      [],
    ],
    [
      // WHY: the warning read only its own field — the @meta.id a block gives an auto-increment field was not seen.
      "@db.default.increment and a block's @meta.id",
      {
        "table.as": table("    @db.default.increment\n    seq: number"),
        "extra.as": block("    @meta.id\n    seq"),
      },
      [],
    ],
    [
      // WHY: a field the view inherits is its parent's node — the runtime set left out the view's same-file block, so an ignored field was read as a missing table field.
      "a same-file block on a field the view inherits from a plain interface",
      {
        "view.as": `${VIEW_SOURCE}export interface Dto {
    extra: string
}
@db.view.for Order
export interface OrderView extends Dto {
    a: Order.a
}
annotate OrderView {
    @db.ignore
    extra
}
`,
      },
      [],
    ],
  ];

  it.each(CASES)("%s", async (_name, files, expected) => {
    const found = (await diagnosticsIn(files)).map((d) => `${d.file}:${d.line} ${d.message}`);
    expect(found.toSorted()).toEqual(expected.toSorted());
  });

  /** `Item.code` typed by an annotated alias, and two blocks on it in two files. */
  const TWO_BLOCKS = {
    "table.as": `@meta.description 'A code'\nexport type Code = string\n${table("    @meta.label 'Code'\n    code: Code")}`,
    "a.as": block("    @meta.readonly\n    code"),
    "b.as": block("    @meta.sensitive\n    code"),
  };

  it("effectiveAnnotations reads a block's landed copy as the declared field", async () => {
    const { repo, doc } = await buildFiles(TWO_BLOCKS);
    expect([...(await repo.diagnostics()).values()].flat()).toEqual([]);
    // WHY: the copy alone reads as its own block over the field — block b's @meta.sensitive was not seen.
    expect(effectiveNamesAt(doc("a.as"), "meta.readonly")).toEqual([
      "meta.description",
      "meta.label",
      "meta.readonly",
      "meta.sensitive",
    ]);
  });

  it("effectiveAnnotations with { type: false } leaves out what the field inherits through its type", async () => {
    const { doc } = await buildFiles(TWO_BLOCKS);
    // WHY: a rule that counts only what the field is given (on it, or by its blocks) must not see the alias's @meta.description.
    expect(effectiveNamesAt(doc("a.as"), "meta.readonly", { type: false })).toEqual([
      "meta.label",
      "meta.readonly",
      "meta.sensitive",
    ]);
  });

  it("effectiveAnnotations of a field the interface inherits keeps the set its copy lands with", async () => {
    const { repo, doc } = await buildFiles({
      ...TWO_BLOCKS,
      "table.as": `export interface Base {\n    code: string\n}\n@db.table 'p19_items'\nexport interface Item extends Base {\n    @meta.id\n    id: string\n}\n`,
    });
    expect([...(await repo.diagnostics()).values()].flat()).toEqual([]);
    // WHY: a block on an inherited field writes another node at runtime — no declared field maps the copy, so it reads as its own block over the field.
    expect(effectiveNamesAt(doc("a.as"), "meta.readonly")).toEqual(["meta.readonly"]);
  });
});

describe("cross-field rules see the other fields a block writes", () => {
  const POST = `${USER}
@db.table 'ab_posts'
export interface Post {
    @meta.id
    id: string
    authorId: User.id
    author?: User
}
`;

  it.each(["annotate Post", "export annotate Post as PostCopy"])(
    "%s: a foreign key and its relation written in one block",
    async (head) => {
      const source = `${POST}${head} {
    @db.rel.FK
    authorId
    @db.rel.to
    author
}`;
      expect(await diagnosticsIn({ "fixture.as": source })).toEqual([]);
    },
  );
});

// A relation to the table the block writes into reads that table as the
// block lands it, so a self-relation can be completed in one block.
describe("a relation to the block's own table", () => {
  it("a self-referencing @db.rel.FK / .to / .from, the block in another file", async () => {
    const found = await diagnosticsIn({
      "category.as": `
@db.table 'ab_categories'
export interface Category {
    @meta.id
    id: string
    parentId?: Category.id
    parent?: Category
    children: Category[]
}`,
      "relations.as": `import { Category } from './category'

annotate Category {
    @db.rel.FK
    parentId
    @db.rel.to
    parent
    @db.rel.from
    children
}`,
    });
    expect(found).toEqual([]);
  });

  it("a foreign key to a unique key the same block declares", async () => {
    const source = `
@db.table 'ab_cats'
export interface Cat {
    @meta.id
    id: string
    code: string
    parentCode?: Cat.code
}
annotate Cat {
    @db.index.unique 'c'
    code
    @db.rel.FK
    parentCode
}`;
    expect(await diagnosticsIn({ "fixture.as": source })).toEqual([]);
  });

  it("a @db.rel.via whose junction is the block's own table", async () => {
    const source = `
@db.table 'ab_labels'
export interface Label {
    @meta.id
    id: string
}
@db.table 'ab_nodes'
export interface Node {
    @meta.id
    id: string
    parentId?: Node.id
    labelId: Label.id
    labels: Label[]
}
annotate Node {
    @db.rel.FK
    parentId
    @db.rel.FK
    labelId
    @db.rel.via Node
    labels
}`;
    expect(await diagnosticsIn({ "fixture.as": source })).toEqual([]);
  });
});

describe("type-level db annotations in annotate blocks are checked on the type they land on", () => {
  it.each([
    ["annotate User", "annotate User {\n}"],
    ["annotate User as Admin", "export annotate User as Admin {\n}"],
  ])("%s: the table's annotations see its @db.table", async (_name, block) => {
    const source = `${USER}
@db.table.sortable 'manual'
@db.table.filterable 'manual'
@db.depth.limit 2
${block}`;
    expect(await diagnosticsIn({ "fixture.as": source })).toEqual([]);
  });

  it("on a type that is no table they are refused, on the annotation", async () => {
    const result = await diagnosticsIn({
      "fixture.as": `
export interface Plain {
    @meta.id
    id: string
}
@db.table.sortable 'manual'
annotate Plain {
}`,
    });
    expect(result).toEqual([
      {
        file: "fixture.as",
        line: 5,
        severity: 1,
        message: "@db.table.sortable requires @db.table on the same interface",
      },
    ]);
  });

  it("@db.table on an annotate … as copy makes the copy a table for its fields' annotations", async () => {
    const source = `
export interface Plain {
    @meta.id
    id: string
    rating: string
}
@db.table 'ab_rated'
export annotate Plain as Rated {
    @db.column.sortable
    rating
}`;
    expect(await diagnosticsIn({ "fixture.as": source })).toEqual([]);
  });

  it("@db.table.preferredId.uniqueIndex sees the unique indexes of the type", async () => {
    const result = await diagnosticsIn({
      "fixture.as": `
@db.table 'ab_posts'
export interface Post {
    @meta.id
    id: string
    @db.index.unique "by_slug"
    slug: string
}
@db.table.preferredId.uniqueIndex "by_title"
annotate Post {
}`,
    });
    expect(result.map((d) => [d.line, d.message])).toEqual([
      [
        8,
        '@db.table.preferredId.uniqueIndex("by_title") does not match any declared @db.index.unique on this interface; declared groups: ["by_slug"].',
      ],
    ]);
  });
});

describe("editor scopes of db annotations in annotate blocks", () => {
  const SOURCE = `
@db.table 'ab_posts'
export interface Post {
    @meta.id
    id: string
    @db.rel.from
    comments: Comment[]
    currency: string
    title: string
    amount: decimal
}
@db.table 'ab_comments'
export interface Comment {
    @meta.id
    id: string
    @db.rel.FK
    postId: Post.id
    text: string
}
annotate Post {
    @db.rel.filter \`text != ''\`
    comments
    @db.amount.currency.ref 'currency'
    amount
}`;

  it("the scope of a query argument and the fields a sibling argument offers", async () => {
    const doc = (await buildFiles({ "lsp.as": SOURCE })).doc("lsp.as");
    expect(doc.getDiagMessages().map((m) => m.message)).toEqual([]);
    const filter = doc.annotations.find((a) => a.name === "db.rel.filter")!;
    expect(getQueryScope(filter.args[0], doc)).toEqual({
      allowedTypes: ["Comment"],
      unqualifiedTarget: "Comment",
    });
    const currency = doc.annotations.find((a) => a.name === "db.amount.currency.ref")!;
    expect(getValueCandidates(currency.token, 0, doc)?.map((c) => c.value)).toEqual([
      "id",
      "currency",
      "title",
    ]);
  });
});
