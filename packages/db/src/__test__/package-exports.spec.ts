import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

/**
 * Every published entry names its declarations per format: the packages are
 * `"type": "module"`, so TypeScript takes one shared `.d.mts` for an ES module
 * and refuses it to a CommonJS importer (TS1471 / TS1479), whose `.cjs` works.
 */
const PACKAGES = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const entries = readdirSync(PACKAGES).flatMap((dir) => {
  const manifest = join(PACKAGES, dir, "package.json");
  if (!existsSync(manifest)) return [];
  const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
    name: string;
    private?: boolean;
    exports?: Record<string, unknown>;
  };
  if (pkg.private || !pkg.exports) return [];
  return Object.entries(pkg.exports)
    .filter(([subpath]) => subpath !== "./package.json")
    .map(([subpath, target]) => [pkg.name + subpath.slice(1), target] as const);
});

describe("package exports", () => {
  it.each(entries)("%s: declarations of its own for import and require", (_, target) => {
    const { default: esm } = (target as { import: { default: string } }).import;
    const base = esm.replace(/\.mjs$/, "");
    expect(target).toEqual({
      import: { types: `${base}.d.mts`, default: `${base}.mjs` },
      require: { types: `${base}.d.cts`, default: `${base}.cjs` },
    });
  });
});
