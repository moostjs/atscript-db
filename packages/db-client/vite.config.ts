import atscriptVite from "unplugin-atscript/vite";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [atscriptVite()],
  // (specs compile their fixtures: the 5 s default fails on a busy machine)
  test: { testTimeout: 30_000, hookTimeout: 60_000 },
  pack: {
    entry: ["src/index.ts", "src/validator.ts", "src/offline.ts"],
    dts: true,
    format: ["esm", "cjs"],
    deps: {
      // A package that is not a dependency would end up as a second copy in dist: refuse it
      onlyBundle: [],
      neverBundle: [/^@atscript\//, /^@uniqu\//],
    },
  },
});
