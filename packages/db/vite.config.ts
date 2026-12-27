import atscriptRolldown from "unplugin-atscript/rolldown";
import atscriptVite from "unplugin-atscript/vite";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [atscriptVite()],
  // (specs compile their fixtures: the 5 s default fails on a busy machine)
  test: { testTimeout: 30_000, hookTimeout: 60_000 },
  pack: {
    // A package that is not a dependency would end up as a second copy in dist: refuse it
    deps: { onlyBundle: [] },
    entry: [
      "src/index.ts",
      "src/sync.ts",
      "src/plugin.ts",
      "src/rel.ts",
      "src/agg.ts",
      "src/shared.ts",
      "src/ops.ts",
      "src/validator.ts",
      "src/meta.ts",
      "src/rows.ts",
    ],
    dts: true,
    // `DbSpace` is an `AsyncDisposable`: a project whose `lib` lacks it (a browser app) gets it here.
    banner: { dts: '/// <reference lib="esnext.disposable" />' },
    format: ["esm", "cjs"],
    plugins: [atscriptRolldown()],
    inputOptions: {
      onwarn(warning, defaultHandler) {
        if (warning.code === "MIXED_EXPORTS") return;
        defaultHandler(warning);
      },
    },
  },
});
