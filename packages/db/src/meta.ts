// `@atscript/db/meta` — the type `/meta` serves, built the server's way
// (since 0.1.197). Browser-safe: no Node built-ins, no adapters or tables.
export { metaSerializeOptions, serializeMetaType } from "./meta/serialize";
export { applyTerminalRefs, resolveTerminalRef, resolveProp } from "./meta/terminal-ref";
export type { TTerminalRef } from "./meta/terminal-ref";
// Host-computed view fields (`@db.compute.host`, since 0.1.205): plan a read
// the way the server does, and the neutral host-computation types.
export { planHostSelect, hostComputeInputs } from "./query/host-select";
// Managed views (here since 0.1.207): a view's `@db.view.for` entry type, a
// `@db.view.writable` view's own (read-only) fields.
export { viewEntryType, writableViewReadOnlyFields } from "./shared/view-entry";
export type {
  THostSelectSource,
  THostSelectPlan,
  THostComputeContext,
  THostComputeFn,
} from "./query/host-select";
// Exact kinds (`decimal`, `long`; since 0.1.209): canonical long text, value identity and order.
export { canonicalLong, compareExact, exactKey, toDecimalString } from "./shared/exact";
export type { TExactKind } from "./shared/exact";
