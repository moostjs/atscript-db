// `@atscript/db/meta` — the type `/meta` serves, built the server's way
// (since 0.1.197). Browser-safe: no Node built-ins, no adapters or tables.
export { metaSerializeOptions, serializeMetaType } from "./meta/serialize";
export { applyTerminalRefs, resolveTerminalRef, resolveProp } from "./meta/terminal-ref";
export type { TTerminalRef } from "./meta/terminal-ref";
