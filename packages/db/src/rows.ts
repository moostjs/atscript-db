// `@atscript/db/rows` — filters, sorting, projection and totals over plain rows
// in memory: what the memory adapter runs on, and a client on the rows it keeps
// for the time without a network. One implementation, so both answer alike.
// Browser-safe: no Node built-ins, no adapters or tables.
export {
  buildMemoryPredicate,
  exactIdentity,
  exactPathReader,
  getPath,
  pathReader,
  prepareRelationSets,
} from "./rows/filter";
export type { MemoryExactPathsOf, MemoryRowLoader, RelationSets } from "./rows/filter";
export { compileProjection, paginate, projectRow, setPath, sortRows } from "./rows/engine";
export type { ProjectRowOptions } from "./rows/engine";
export { aggregateRows } from "./rows/aggregate";
export { cloneValue } from "./rows/clone";
export { RowsModel } from "./rows/query";
export type { TRowsQuery } from "./rows/query";
export { searchTermGroups, searchTermPhrase } from "./shared/search-term";
export { nestDottedWith } from "./shared/with-nesting";
