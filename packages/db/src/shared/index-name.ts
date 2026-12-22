import { fnv1a32 } from "./fnv";

/** The longest identifier PostgreSQL keeps, in bytes; longer names are cut silently. */
const MAX_NAME_BYTES = 63;

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

/**
 * The physical name of a managed index on an engine where index names are
 * unique per database or schema, not per table (SQLite, PostgreSQL):
 * `atscript__<type>__<table>__<name>` for the index `key`
 * `atscript__<type>__<name>` (`TDbIndex.key`) of `tableName`. At most 63
 * bytes; a longer name is cut and ends in `_` + 8 hex digits, a hash of the
 * whole name — so does a name two tables could share because of where its
 * underscores fall. The same input always gives the same name.
 */
export function tableIndexName(tableName: string, key: string): string {
  const [, prefix = "", name = key] = /^(atscript__[a-z]+__)(.*)$/s.exec(key) ?? [];
  const full = `${prefix}${tableName}__${name}`;
  const ambiguous = tableName.endsWith("_") || name.startsWith("_") || name.includes("__");
  if (!ambiguous && byteLength(full) <= MAX_NAME_BYTES) return full;
  // (hashed as a pair: the joined text is what may be ambiguous)
  const hash = fnv1a32(JSON.stringify([tableName, key])) >>> 0;
  const suffix = `_${hash.toString(16).padStart(8, "0")}`;
  const chars = [...full];
  while (byteLength(chars.join("")) > MAX_NAME_BYTES - suffix.length) chars.pop();
  return chars.join("") + suffix;
}
