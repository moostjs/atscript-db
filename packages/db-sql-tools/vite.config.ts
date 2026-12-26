import { defineConfig } from "vite-plus";

export default defineConfig({
  // (specs compile their fixtures: the 5 s default fails on a busy machine)
  test: { testTimeout: 30_000, hookTimeout: 60_000 },
  pack: {
    // A package that is not a dependency would end up as a second copy in dist: refuse it
    deps: { onlyBundle: [] },
    dts: true,
    format: ["esm", "cjs"],
  },
});
