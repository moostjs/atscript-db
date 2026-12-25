import { describe, it, expect } from "vite-plus/test";
import type { AtscriptRepo, TOutput } from "@atscript/core";

import { generateModelManifest } from "../plugin/manifest";

/**
 * Unit coverage for the dbPlugin model-manifest generator: entity selection,
 * table/view split, @db.space grouping, alias dedup across files, relative
 * import specifiers, and the format gate.
 */

type TStubNode = {
  annotations: { name: string; args: { text: string }[] }[];
  countAnnotations: (name: string) => number;
};

function makeNode(annotations: { name: string; args: { text: string }[] }[]): TStubNode {
  return {
    annotations,
    countAnnotations: (name) => annotations.filter((a) => a.name === name).length,
  };
}

type TStubDoc = {
  exports: Map<string, TStubNode>;
  exportedDeclaration: (name: string) => { doc: TStubDoc; node: TStubNode } | undefined;
};

/**
 * An `export annotate` block standing for the name (atscript 0.2.34): the export map holds the
 * block (with the block's own annotations), and the name resolves to a declaration — in another
 * file (`from`), or in this file (`local`, the declaration the block targets).
 */
const block = (
  to: { from: string } | { local: TStubNode },
  annotations: TStubNode["annotations"] = [],
): TStubNode => ({ ...makeNode(annotations), to }) as TStubNode;

function makeRepo(root: string, docs: Record<string, Record<string, TStubNode>>): AtscriptRepo {
  const stubs = new Map<string, TStubDoc>();
  for (const [uri, exports] of Object.entries(docs)) {
    const doc: TStubDoc = {
      exports: new Map(Object.entries(exports)),
      exportedDeclaration(name) {
        const node = doc.exports.get(name);
        const to = (node as { to?: { from?: string; local?: TStubNode } } | undefined)?.to;
        if (to?.from) return stubs.get(to.from)?.exportedDeclaration(name);
        const target = to?.local ?? node;
        return target && { doc, node: target };
      },
    };
    stubs.set(uri, doc);
  }
  return {
    root,
    openDocument: async (uri: string) => stubs.get(uri),
  } as unknown as AtscriptRepo;
}

function makeOutput(sources: string[]): TOutput[] {
  return sources.map((source) => ({
    fileName: "x.js",
    content: "",
    source,
    target: "",
  }));
}

const table = (name: string, space?: string): TStubNode =>
  makeNode([
    { name: "db.table", args: [{ text: name }] },
    ...(space ? [{ name: "db.space", args: [{ text: space }] }] : []),
  ]);
const view = (name: string): TStubNode => makeNode([{ name: "db.view", args: [{ text: name }] }]);

describe("generateModelManifest", () => {
  it("emits tables/views/models grouped by space with relative .as imports", async () => {
    const repo = makeRepo("/proj", {
      "file:///proj/src/models/user.as": {
        User: table("users"),
        Helper: makeNode([]), // not a db entity — excluded
      },
      "file:///proj/src/feeds/feed-run.as": {
        FeedRun: table("feed_runs", "analytics"),
        ActiveFeeds: view("active_feeds"),
      },
    });
    const output = makeOutput([
      "file:///proj/src/models/user.as",
      "file:///proj/src/feeds/feed-run.as",
    ]);

    await generateModelManifest({ path: "src/atscript.models.ts" }, output, "dts", repo);

    const manifest = output.find((o) => o.target === "/proj/src/atscript.models.ts");
    expect(manifest).toBeDefined();
    const content = manifest!.content;

    expect(content).toContain('import { User } from "./models/user.as"');
    expect(content).toContain('import { ActiveFeeds } from "./feeds/feed-run.as"');
    // Sources are sorted (feeds < models), exports sorted per doc.
    expect(content).toContain("export const dbTables = [FeedRun, User] as const");
    expect(content).toContain("export const dbViews = [ActiveFeeds] as const");
    expect(content).not.toContain("Helper");
    // Views without @db.space group into "default" too.
    expect(content).toContain('"default": [ActiveFeeds, User]');
    expect(content).toContain('"analytics": [FeedRun]');
  });

  it("splits views out of dbTables and derives the aggregates without repeating them", async () => {
    const repo = makeRepo("/proj", {
      "file:///proj/a.as": { T: table("t"), V: view("v") },
    });
    const output = makeOutput(["file:///proj/a.as"]);
    await generateModelManifest({ path: "manifest.ts" }, output, "dts", repo);
    const content = output.at(-1)!.content;
    expect(content).toContain("export const dbTables = [T] as const");
    expect(content).toContain("export const dbViews = [V] as const");
    // Aggregates reference the kind lists — each alias is listed exactly once.
    expect(content).toContain("export const atscriptModels = [...dbTables, ...dbViews] as const");
    // Single space → the group is a reference, not a third copy of the list.
    expect(content).toContain('"default": atscriptModels,');
  });

  // WHY: a project without a bundler compiles `user.as` to `user.as.js`; Node cannot load `.as`.
  it("imports the models with the configured module extension", async () => {
    const repo = makeRepo("/proj", { "file:///proj/a.as": { T: table("t") } });
    const output = makeOutput(["file:///proj/a.as"]);
    const options = { path: "manifest.ts", moduleExtension: ".as.js" } as const;
    await generateModelManifest(options, output, "dts", repo);
    expect(output.at(-1)!.content).toContain('import { T } from "./a.as.js"');
  });

  it("dedupes colliding export names across files with import aliases", async () => {
    const repo = makeRepo("/proj", {
      "file:///proj/a.as": { User: table("users_a") },
      "file:///proj/b.as": { User: table("users_b") },
    });
    const output = makeOutput(["file:///proj/a.as", "file:///proj/b.as"]);
    await generateModelManifest({ path: "manifest.ts" }, output, "dts", repo);
    const content = output.at(-1)!.content;
    expect(content).toContain('import { User } from "./a.as"');
    expect(content).toContain('import { User as User_1 } from "./b.as"');
    expect(content).toContain("[User, User_1]");
    // No views → still a (typed) empty tuple, not a bare mutable array.
    expect(content).toContain("export const dbViews = [] as const");
  });

  // WHY: since atscript 0.2.34 `export annotate User {}` re-exports `User` from the block's
  // file. The manifest listed every exported name, so a table re-exported by a block file
  // was imported twice (`User` and `User_1`), registering the same table twice.
  it("lists a table once, from the file declaring it, not from files re-exporting it", async () => {
    const repo = makeRepo("/proj", {
      "file:///proj/user.as": { User: table("users") },
      // `@db.space 'ui' export annotate User {}`: the block carries a db annotation of its own
      "file:///proj/user.ui.as": {
        User: block({ from: "file:///proj/user.as" }, [
          { name: "db.table", args: [{ text: "users" }] },
        ]),
      },
    });
    const output = makeOutput(["file:///proj/user.as", "file:///proj/user.ui.as"]);
    await generateModelManifest({ path: "manifest.ts" }, output, "dts", repo);
    const content = output.at(-1)!.content;
    expect(content).toContain('import { User } from "./user.as"');
    expect(content).not.toContain("user.ui.as");
    expect(content).not.toContain("User_1");
  });

  // WHY: a table declared without `export` and exported by an `export annotate` block of its own
  // file — the export map holds the block, which carries no `@db.table` — was left out.
  it("lists a table its own file exports through an export annotate block", async () => {
    const repo = makeRepo("/proj", {
      "file:///proj/order.as": { Order: block({ local: table("orders") }) },
    });
    const output = makeOutput(["file:///proj/order.as"]);
    await generateModelManifest({ path: "manifest.ts" }, output, "dts", repo);
    expect(output.at(-1)!.content).toContain('import { Order } from "./order.as"');
  });

  it("does nothing for non-dts formats (narrowed special-purpose builds)", async () => {
    const repo = makeRepo("/proj", { "file:///proj/a.as": { T: table("t") } });
    const output = makeOutput(["file:///proj/a.as"]);
    const before = output.length;
    await generateModelManifest({ path: "manifest.ts" }, output, "js", repo);
    expect(output.length).toBe(before);
  });
});
