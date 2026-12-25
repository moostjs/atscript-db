// `@atscript/db/meta` — the type `/meta` serves, built the server's way.
// Browser-safe: no Node built-ins, no adapters or tables.
export { metaSerializeOptions, serializeMetaType } from "./meta/serialize";
export { applyTerminalRefs, resolveTerminalRef, resolveProp } from "./meta/terminal-ref";
export type { TTerminalRef } from "./meta/terminal-ref";
// Host-computed view fields (`@db.compute.host`): plan a read
// the way the server does, and the neutral host-computation types.
export { planHostSelect, hostComputeInputs } from "./query/host-select";
// Managed views: a view's `@db.view.for` entry type, a
// `@db.view.writable` view's own (read-only) fields.
export { viewEntryType, writableViewReadOnlyFields } from "./shared/view-entry";
export type {
  THostSelectSource,
  THostSelectPlan,
  THostComputeContext,
  THostComputeFn,
} from "./query/host-select";
// Amounts of money (`@db.amount.*`): what a field says, and the digits of a currency.
export { amountOf, currencyDigits } from "./shared/amount";
export type { TAmount } from "./shared/amount";
// Exact kinds (`decimal`, `long`): canonical long text, value identity and order.
export { canonicalLong, compareExact, exactKey, toDecimalString } from "./shared/exact";
export type { TExactKind } from "./shared/exact";
