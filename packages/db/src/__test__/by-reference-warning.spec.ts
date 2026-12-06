import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtscriptRepo, build } from "@atscript/core";
import { tsPlugin } from "@atscript/typescript";
import { afterEach, describe, expect, it } from "vite-plus/test";

import dbPlugin from "../plugin";

// A form field declared by reference (`tags: Article.tags`) does not inherit `@db.json`,
// `@db.encrypted` or `@db.patch.strategy`. Where a form's patch reads them — a `@db.json` /
// `@db.encrypted` array is sent whole, an emptied child of a `"merge"` object as `null` — a
// field that drops them patches wrong (array ops on a JSON column refused, the child kept), so
// the db plugin warns. Elsewhere (an object or a scalar, the default `"replace"`) it does not.

interface TDiagnostic {
  file: string;
  line: number;
  severity: number | undefined;
  message: string;
}

/** The dirs the tests wrote, removed after each. */
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Writes `files` (name → source) to a fresh dir. */
function writeFiles(files: Record<string, string>): string {
  const rootDir = mkdtempSync(join(tmpdir(), "by-reference-"));
  dirs.push(rootDir);
  for (const [name, source] of Object.entries(files)) writeFileSync(join(rootDir, name), source);
  return rootDir;
}

/** Diagnostics of a build of `files`: the file, the (0-based) line, the severity and the message of each. */
async function diagnosticsIn(files: Record<string, string>): Promise<TDiagnostic[]> {
  const rootDir = writeFiles(files);
  const repo = await build({
    rootDir,
    entries: Object.keys(files),
    plugins: [tsPlugin(), dbPlugin()],
  });
  return [...(await repo.diagnostics()).entries()].flatMap(([uri, messages]) =>
    messages.map((m) => ({
      file: uri.slice(uri.lastIndexOf("/") + 1),
      line: m.range.start.line,
      severity: m.severity,
      message: m.message,
    })),
  );
}

/** The by-reference warnings among `list`. */
const byReference = <T extends { message: string }>(list: T[]) =>
  list.filter((d) => d.message.includes("a field declared by reference does not inherit"));

const ARTICLE = `
@db.table 'br_articles'
export interface Article {
    @meta.id
    id: string
    title: string
    labels: string[]
    @db.json
    tags: string[]
    @db.encrypted
    secretTags?: string[]
    @db.json
    @db.encrypted
    archive?: string[]
    @db.encrypted
    secret?: string
    @db.json
    payload?: { kind?: string }
    @db.patch.strategy "merge"
    settings: {
        theme?: string
        locale?: string
    }
    @db.patch.strategy "replace"
    layout?: { columns?: number }
    @db.json
    @db.patch.strategy "replace"
    notes: { text: string }[]
}
`;

/** `article.as` and `form.as`, its form type holding `fields` (one per line, from line 3). */
function withForm(fields: string, form = "export interface ArticleForm") {
  return {
    "article.as": ARTICLE,
    "form.as": `import { Article } from './article'\n\n${form} {\n${fields}\n}\n`,
  };
}

/** The warning on field `field` (declared as `target`) that drops `list`, the annotations as written. */
function warning(field: string, target: string, list: string, many = false) {
  return `Field '${field}' references ${target}, which carries ${list} — restate ${many ? "them" : list} on this field, or declare its type directly: a field declared by reference does not inherit ${many ? "them" : "it"}`;
}

describe("a field declared by reference that drops an annotation its patch reads", () => {
  it.each([
    ["@db.json on an array", "tags: Article.tags", warning("tags", "Article.tags", "@db.json")],
    [
      "@db.encrypted on an array",
      "secretTags?: Article.secretTags",
      warning("secretTags", "Article.secretTags", "@db.encrypted"),
    ],
    [
      '@db.patch.strategy "merge"',
      "settings: Article.settings",
      warning("settings", "Article.settings", '@db.patch.strategy "merge"'),
    ],
    [
      "two annotations, in one warning",
      "archive?: Article.archive",
      warning("archive", "Article.archive", "@db.json, @db.encrypted", true),
    ],
    [
      '@db.json, not the default "replace" strategy beside it',
      "notes: Article.notes",
      warning("notes", "Article.notes", "@db.json"),
    ],
  ])("warns for %s, on the field, in the form's file", async (_, field, message) => {
    const diagnostics = await diagnosticsIn(withForm(`    ${field}`));
    expect(diagnostics).toEqual([{ file: "form.as", line: 3, severity: 2, message }]);
  });

  it("reads the target's annotations from its annotate blocks too", async () => {
    const files = withForm("    labels: Article.labels");
    files["article.as"] += "\nannotate Article {\n    @db.json\n    labels\n}\n";
    expect(byReference(await diagnosticsIn(files)).map((d) => [d.file, d.line])).toEqual([
      ["form.as", 3],
    ]);
  });

  it("names only the annotations the field does not restate", async () => {
    const diagnostics = await diagnosticsIn(
      withForm("    @db.json\n    archive?: Article.archive"),
    );
    expect(byReference(diagnostics).map((d) => d.message)).toEqual([
      warning("archive", "Article.archive", "@db.encrypted"),
    ]);
  });

  it("warns on a nested object's field and in a type", async () => {
    const diagnostics = await diagnosticsIn({
      "article.as": ARTICLE,
      "form.as": `import { Article } from './article'

export interface ArticleForm {
    meta: {
        tags: Article.tags
    }
}

export type ArticleDraft = {
    secretTags?: Article.secretTags
}
`,
    });
    expect(diagnostics.map((d) => [d.line, d.message.split(",")[0]])).toEqual([
      [4, "Field 'tags' references Article.tags"],
      [9, "Field 'secretTags' references Article.secretTags"],
    ]);
  });

  it("warns on a reference in parentheses or with | null", async () => {
    // (a `T | null` object is the object to a merge: its emptied child is sent as `null` too)
    const diagnostics = await diagnosticsIn(
      withForm("    tags: (Article.tags)\n    settings?: Article.settings | null"),
    );
    expect(diagnostics.map((d) => [d.line, d.message.split(",")[0]])).toEqual([
      [3, "Field 'tags' references Article.tags"],
      [4, "Field 'settings' references Article.settings"],
    ]);
  });
});

describe("no warning", () => {
  it.each([
    ["@db.json", "    @db.json\n    tags: Article.tags"],
    ["@db.encrypted", "    @db.encrypted\n    secretTags?: Article.secretTags"],
    ["@db.patch.strategy", '    @db.patch.strategy "merge"\n    settings: Article.settings'],
    [
      "@db.patch.strategy with another value",
      '    @db.patch.strategy "replace"\n    settings: Article.settings',
    ],
    ["both of two", "    @db.json\n    @db.encrypted\n    archive?: Article.archive"],
  ])("when the field restates %s", async (_, fields) => {
    // (and nothing else reports on the restated annotation)
    expect(await diagnosticsIn(withForm(fields))).toEqual([]);
  });

  it("when an annotate block restates it", async () => {
    const files = withForm("    tags: Article.tags");
    files["form.as"] += "\nannotate ArticleForm {\n    @db.json\n    tags\n}\n";
    expect(await diagnosticsIn(files)).toEqual([]);
  });

  it.each([
    ["an encrypted scalar", "secret?: Article.secret"],
    ["a @db.json object", "payload?: Article.payload"],
    ['a "replace" strategy', "layout?: Article.layout"],
    ["a @db.json array referenced with | null, a union field", "tags?: Article.tags | null"],
    ["a field without these annotations", "title: Article.title"],
  ])("for %s: a form sends it the same way either way", async (_, field) => {
    expect(await diagnosticsIn(withForm(`    ${field}`))).toEqual([]);
  });

  it("for a @db.json primitive, which restating would only warn about", async () => {
    const files = withForm("    raw?: Article.raw");
    files["article.as"] = ARTICLE.replace(
      "    title: string",
      "    title: string\n    @db.json\n    raw?: string",
    );
    expect((await diagnosticsIn(files)).filter((d) => d.file === "form.as")).toEqual([]);
  });

  it.each([
    [
      "@db.table",
      "    @meta.id\n    id: string\n    tags: Article.tags\n    settings: Article.settings",
      "@db.table 'br_article_copies'\nexport interface ArticleCopy",
    ],
    [
      "@db.view",
      "    id: Article.id\n    tags: Article.tags\n    settings: Article.settings",
      "@db.view 'br_article_view'\n@db.view.for Article\nexport interface ArticleView",
    ],
    [
      "@db.table given by an annotate block",
      "    @meta.id\n    id: string\n    tags: Article.tags\n    settings: Article.settings",
      "export interface ArticleCopy",
      "\n@db.table 'br_article_copies'\nannotate ArticleCopy {\n}\n",
    ],
    [
      "@db.view.for given by an annotate block",
      "    id: Article.id\n    tags: Article.tags\n    settings: Article.settings",
      "export interface ArticleView",
      "\n@db.view.for Article\nannotate ArticleView {\n}\n",
    ],
  ])("in a %s interface", async (_, fields, form, block = "") => {
    // (a table or view maps its fields through references: what it stores is its own rule)
    const files = withForm(fields, form);
    files["form.as"] += block;
    expect(byReference(await diagnosticsIn(files))).toEqual([]);
  });
});

describe("as the language server reads it", () => {
  // The language server keeps one document per file, updates it on every edit and reports its
  // `getDiagMessages()` after checking its imports: the warning follows edits to the form and to
  // the table it references.
  it("appears and clears with edits to either file", async () => {
    const files = withForm("    tags: Article.tags");
    const rootDir = writeFiles(files);
    const repo = new AtscriptRepo(rootDir, { rootDir, plugins: [tsPlugin(), dbPlugin()] });
    const formUri = `file://${join(rootDir, "form.as")}`;
    const articleUri = `file://${join(rootDir, "article.as")}`;
    const check = async () => {
      const doc = await repo.openDocument(formUri);
      await repo.checkDoc(doc);
      return byReference(doc.getDiagMessages()).map((m) => m.range.start.line);
    };

    const form = await repo.openDocument(formUri, files["form.as"]);
    expect(await check()).toEqual([3]);

    // the form restates it
    await repo.openDocument(
      formUri,
      files["form.as"].replace("    tags", "    @db.json\n    tags"),
    );
    expect(await check()).toEqual([]);

    // back, then the table drops it
    await repo.openDocument(formUri, files["form.as"]);
    expect(await check()).toEqual([3]);
    await repo.openDocument(articleUri, ARTICLE.replace("@db.json\n    tags", "tags"));
    expect(await check()).toEqual([]);

    // (the same document all along: the language server's)
    expect(await repo.openDocument(formUri)).toBe(form);
  });
});
