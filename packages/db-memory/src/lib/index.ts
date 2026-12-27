import { DbSpace } from "@atscript/db";

import { MemoryAdapter, clearMemoryDatabase } from "./memory-adapter";

// Public adapter surface: `MemoryAdapter`, `MemoryProviderFn`, `setMemoryProvider`.
export { MemoryAdapter, setMemoryProvider } from "./memory-adapter";
export type { MemoryProviderFn } from "./memory-adapter";

// The reusable in-memory query engine (`@atscript/db/rows`), re-exported BY NAME
// (never `export *`) so its internal dot-path helpers stay private:
// - `buildMemoryPredicate` — the JS-native `(filter) => (row) => boolean`
//   compiler, the parallel to db-mongo's exported `buildMongoFilter`.
// - `sortRows` / `projectRow` — the pure `$sort` and `$select` engine the
//   `MemoryAdapter` delegates to.
// Together these three are the whole engine a non-adapter consumer needs.
export { buildMemoryPredicate, projectRow, sortRows } from "@atscript/db/rows";

/**
 * Creates a {@link DbSpace} backed by an in-memory {@link MemoryAdapter}.
 *
 * Tables default to STORED mode (a `Map` per table in the space's in-memory
 * database, shared by every adapter of the space). To make one table
 * read-only and read-through from a runtime closure, call `setMemoryProvider`
 * (re-exported from {@link ./memory-adapter}) on the space AFTER the table's
 * adapter has been built.
 */
export function createAdapter(): DbSpace {
  const space: DbSpace = new DbSpace(() => new MemoryAdapter(), {
    onClose: () => clearMemoryDatabase(space),
  });
  return space;
}
