import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vite-plus/test";

/**
 * `@atscript/core` is the Atscript compiler: its main entry loads rolldown,
 * whose native binding does not load from a bundled server. A runtime entry
 * may reach `@atscript/core/nav` only. Build-time entries — every package's
 * `./plugin` and `@atscript/db/shared`, the helpers those plugins share —
 * may import the compiler. The walk reads the sources, so it runs before a
 * build.
 */
const PACKAGES = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
/** The only `@atscript/*` entries outside this workspace that run-time code may load. */
const RUNTIME_SAFE = new Set(["@atscript/core/nav", "@atscript/typescript/utils"]);
const isBuildTime = (entry: string) => entry.endsWith("/plugin") || entry === "@atscript/db/shared";

/** Workspace package names, and every published entry → its source file (`./dist/x.mjs` ← `src/x.ts`). */
const NAMES: string[] = [];
const ENTRIES = new Map<string, string>();
for (const dir of readdirSync(PACKAGES)) {
  const manifest = join(PACKAGES, dir, "package.json");
  if (!existsSync(manifest)) continue;
  const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
    name: string;
    exports: Record<string, string | { import?: { default?: string } }>;
  };
  NAMES.push(pkg.name);
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    const file = typeof target === "string" ? target : target.import?.default;
    if (!file?.startsWith("./dist/")) continue;
    const source = join(PACKAGES, dir, "src", basename(file).replace(/\.mjs$/, ".ts"));
    ENTRIES.set(pkg.name + subpath.slice(1), source);
  }
}

const specifierCache = new Map<string, string[]>();

/** Module specifiers a file loads at run time (`import type` / `export type` are erased). */
function runtimeSpecifiers(file: string): string[] {
  const cached = specifierCache.get(file);
  if (cached) return cached;
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    let spec: ts.Expression | undefined;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) spec = node.moduleSpecifier;
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly) spec = node.moduleSpecifier;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      spec = node.arguments[0];
    }
    if (spec && ts.isStringLiteralLike(spec)) specs.push(spec.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest));
  specifierCache.set(file, specs);
  return specs;
}

/** The file a specifier loads; `null` for a package outside the workspace. */
function resolveSpecifier(from: string, spec: string): string | null {
  if (spec.startsWith(".")) {
    const base = resolve(dirname(from), spec);
    const file = [base, `${base}.ts`, join(base, "index.ts")].find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    );
    if (!file) throw new Error(`${relative(PACKAGES, from)}: cannot resolve "${spec}"`);
    return file;
  }
  const entry = ENTRIES.get(spec);
  if (entry) return entry;
  if (isWorkspace(spec)) {
    throw new Error(`${relative(PACKAGES, from)}: "${spec}" is not a published entry`);
  }
  return null;
}

const isWorkspace = (spec: string) =>
  NAMES.some((name) => spec === name || spec.startsWith(`${name}/`));

/** A package import that may load the compiler: an `@atscript/*` entry not known to be safe, rolldown, an unplugin. */
const loadsCompiler = (spec: string) =>
  !isWorkspace(spec) &&
  ((spec.startsWith("@atscript/") && !RUNTIME_SAFE.has(spec)) ||
    /^(rolldown|unplugin-)/.test(spec));

/** The import chain from `entry` to a module importing what `loads` flags (the compiler), or `undefined`. */
function chainToCompiler(
  entry: string,
  loads: (spec: string) => boolean = loadsCompiler,
): string[] | undefined {
  const parent = new Map<string, string | undefined>([[entry, undefined]]);
  const queue = [entry];
  for (const file of queue) {
    // An `.as` model compiles to a module importing `@atscript/typescript/utils` only.
    if (!file.endsWith(".ts")) continue;
    for (const spec of runtimeSpecifiers(file)) {
      if (loads(spec)) {
        const chain: string[] = [];
        for (let at: string | undefined = file; at; at = parent.get(at)) {
          chain.unshift(relative(PACKAGES, at));
        }
        return chain;
      }
      const next = resolveSpecifier(file, spec);
      if (next && !parent.has(next)) {
        parent.set(next, file);
        queue.push(next);
      }
    }
  }
  return undefined;
}

const RUNTIME = [...ENTRIES].filter(([entry]) => !isBuildTime(entry));

describe("runtime entries never load the Atscript compiler", () => {
  it("finds every package's entries", () => {
    expect(RUNTIME.length).toBeGreaterThan(10);
  });

  it.each(RUNTIME)("%s", (_entry, file) => {
    expect(chainToCompiler(file)).toBeUndefined();
  });
});

/**
 * Entries a browser client loads (`@atscript/db/meta`: the served `/meta`
 * type and `planHostSelect`; `@atscript/db/rows`: queries over rows it keeps)
 * — no Node built-in either.
 */
const BROWSER = ["@atscript/db/meta", "@atscript/db/rows"];
const loadsNode = (spec: string) =>
  spec.startsWith("node:") || builtinModules.includes(spec.split("/")[0]!);

describe("browser entries never load a Node built-in", () => {
  it.each(BROWSER)("%s", (entry) => {
    const file = ENTRIES.get(entry);
    expect(file, entry).toBeDefined();
    expect(chainToCompiler(file!, loadsNode)).toBeUndefined();
  });
});
