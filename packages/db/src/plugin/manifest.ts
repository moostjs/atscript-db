import path from "node:path";
import { fileURLToPath } from "node:url";

import type { AtscriptRepo, TOutput } from "@atscript/core";
import { DEFAULT_FORMAT } from "@atscript/core";

import { getAnnotationAlias } from "../shared/annotation-utils";
import { DEFAULT_DB_SPACE } from "../shared/consts";
import { isDbSourceDecl } from "../shared/validation-utils";

/** Options for the generated model manifest (see {@link dbPlugin}). */
export interface TDbManifestOptions {
  /**
   * Output path for the generated module, relative to the config's `rootDir`
   * (with `rootDir: "src"`, `"models.gen.ts"` emits `src/models.gen.ts`).
   */
  path: string;
  /**
   * The extension of the imported models, as in the TypeScript plugin's option of
   * this name: `".as.js"` for a project without a bundler. Default `".as"`.
   */
  moduleExtension?: ".as" | ".as.js" | ".as.mjs";
}

interface TManifestEntry {
  /** Import alias used in the manifest (deduplicated across files). */
  alias: string;
  /** Exported name in the source document. */
  exportName: string;
  /** Manifest-relative import specifier. */
  specifier: string;
  isView: boolean;
  space: string;
}

/**
 * Renders the model-manifest module: an inventory of every exported
 * `@db.table` / `@db.view` entity in the project, grouped by `@db.space`.
 *
 * The manifest is an inventory, NOT an action — consumers pass it (filtered,
 * extended with external-package models, split per space) to `syncSchema` /
 * `assertExposed` themselves.
 *
 * Runs on full builds for the `dts` / default formats (the same gate as
 * `atscript.d.ts`), so narrowed special-purpose builds (e.g. the `asc db sync`
 * temp compile) never shrink a committed manifest.
 */
export async function generateModelManifest(
  options: TDbManifestOptions,
  output: TOutput[],
  format: string,
  repo: AtscriptRepo,
): Promise<void> {
  if (format !== "dts" && format !== DEFAULT_FORMAT) {
    return;
  }

  const manifestTarget = path.isAbsolute(options.path)
    ? options.path
    : path.join(repo.root, options.path);
  const manifestDir = path.dirname(manifestTarget);

  // Unique source documents, discovered from this build's outputs.
  const sources = [...new Set(output.map((o) => o.source).filter(Boolean))].toSorted();

  const docs = await Promise.all(sources.map((source) => repo.openDocument(source)));

  const entries: TManifestEntry[] = [];
  const usedAliases = new Set<string>();
  for (const [i, doc] of docs.entries()) {
    if (!doc) continue;
    const source = sources[i];
    const docPath = source.startsWith("file://") ? fileURLToPath(source) : source;
    // Skip the manifest itself and anything outside the project root.
    if (docPath === manifestTarget) continue;

    let specifier = path.relative(manifestDir, docPath).split(path.sep).join("/");
    if (!specifier.startsWith(".")) specifier = `./${specifier}`;
    if (options.moduleExtension) {
      specifier = specifier.replace(/\.as$/, () => options.moduleExtension!);
    }

    for (const exportName of [...doc.exports.keys()].toSorted((a, b) => a.localeCompare(b))) {
      // An export may be an `export annotate` block: list the declaration it
      // stands for, once — from the file that declares it, not from each file re-exporting it.
      const decl = doc.exportedDeclaration(exportName);
      if (!decl || decl.doc !== doc || !isDbSourceDecl(decl.node)) continue;
      const node = decl.node;
      let alias = exportName;
      for (let n = 1; usedAliases.has(alias); n++) {
        alias = `${exportName}_${n}`;
      }
      usedAliases.add(alias);
      entries.push({
        alias,
        exportName,
        specifier,
        isView: node.countAnnotations("db.view") > 0 || node.countAnnotations("db.view.for") > 0,
        space: getAnnotationAlias(node, "db.space") || DEFAULT_DB_SPACE,
      });
    }
  }

  const imports = entries.map((e) =>
    e.alias === e.exportName
      ? `import { ${e.exportName} } from "${e.specifier}"`
      : `import { ${e.exportName} as ${e.alias} } from "${e.specifier}"`,
  );

  const tables = entries.filter((e) => !e.isView).map((e) => e.alias);
  const views = entries.filter((e) => e.isView).map((e) => e.alias);

  const spaces = new Map<string, string[]>();
  for (const e of entries) {
    const group = spaces.get(e.space) ?? [];
    group.push(e.alias);
    spaces.set(e.space, group);
  }
  const spaceKeys = [...spaces.keys()].toSorted((a, b) =>
    a === DEFAULT_DB_SPACE ? -1 : b === DEFAULT_DB_SPACE ? 1 : a.localeCompare(b),
  );

  const list = (items: string[]) => `[${items.join(", ")}] as const`;

  // Each alias appears exactly once: in its kind list (dbTables/dbViews).
  // atscriptModels derives from those, and when every model lives in a single
  // space the group is a reference too — only genuinely different per-space
  // subsets are spelled out.
  const spaceGroups =
    spaceKeys.length === 1
      ? [`  ${JSON.stringify(spaceKeys[0])}: atscriptModels,`]
      : spaceKeys.map((key) => `  ${JSON.stringify(key)}: ${list(spaces.get(key)!)},`);

  const content = [
    "/* oxlint-disable */",
    "/* eslint-disable */",
    "/**",
    " * 🪄 This file was generated by Atscript (@atscript/db model manifest)",
    " * Do not edit this file!",
    " *",
    " * Re-generate with `npx asc -f dts`.",
    " */",
    ...imports,
    "",
    `export const dbTables = ${list(tables)}`,
    `export const dbViews = ${list(views)}`,
    "/** Every @db.table / @db.view model in this project. */",
    "export const atscriptModels = [...dbTables, ...dbViews] as const",
    '/** Models grouped by @db.space (absent annotation → "default"). */',
    "export const modelsBySpace = {",
    ...spaceGroups,
    "} as const",
    "",
  ].join("\n");

  output.push({
    fileName: path.basename(manifestTarget),
    content,
    source: "",
    target: manifestTarget,
  });
}
