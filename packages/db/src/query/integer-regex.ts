import type { FilterExpr } from "@uniqu/core";

import { isPlainObject, mapItems } from "../shared/object";
import type { TableMetadata } from "../table/table-metadata";
import type { TDbFieldMeta } from "../types";
import { INTEGER_REGEX_OP } from "../shared/search-term";
import { isIntegerTextField } from "./filter-values";

export { INTEGER_REGEX_OP };

/**
 * A pattern without its `g` / `y` flags: they keep a position between tests,
 * and mean nothing to a filter (MongoDB refuses them).
 */
function stateless(pattern: unknown): unknown {
  if (pattern instanceof RegExp) {
    return pattern.global || pattern.sticky
      ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""))
      : pattern;
  }
  if (typeof pattern !== "string") return pattern;
  const flags = /^\/.+\/([a-z]*[gy][a-z]*)$/s.exec(pattern)?.[1];
  return flags === undefined
    ? pattern
    : pattern.slice(0, pattern.length - flags.length) + flags.replace(/[gy]/g, "");
}

/**
 * One field entry with its pattern matches under `op`, and the conditions
 * that need an entry of their own (`rest`): a `RegExp` under `$ne` is a
 * negated match, and an entry holds one `$regex`. The same `value` when it
 * has no pattern match.
 */
function rewriteEntry(
  field: string,
  value: unknown,
  op: string,
): { value: unknown; rest?: FilterExpr[] } {
  if (value instanceof RegExp) return { value: { [op]: stateless(value) } };
  if (!isPlainObject(value)) return { value };
  const { $eq, $ne, $regex } = value;
  if (!($eq instanceof RegExp) && !($ne instanceof RegExp)) {
    if (!("$regex" in value) || (op === "$regex" && stateless($regex) === $regex)) return { value };
  }
  const match = (pattern: unknown) => ({ [field]: { [op]: stateless(pattern) } }) as FilterExpr;
  const out: Record<string, unknown> = {};
  const rest: FilterExpr[] = [];
  for (const [key, operand] of Object.entries(value)) {
    if (key === "$regex") out[op] = stateless(operand);
    else if (key === "$ne" && $ne instanceof RegExp) rest.push({ $not: match($ne) } as FilterExpr);
    else if (key === "$eq" && $eq instanceof RegExp) {
      if ($regex === undefined) out[op] = stateless($eq);
      else rest.push(match($eq));
    } else out[key] = operand;
  }
  return { value: out, rest };
}

/**
 * Every pattern match of a LOGICAL filter as one operator: a `RegExp` — bare
 * or the operand of `$eq` — is `$regex`, under `$ne` its negation; `$regex` on
 * an integer search member is {@link INTEGER_REGEX_OP}. `fieldOf` names the
 * field whose values a key holds: a table field by default, an aggregate's
 * source in a condition over result columns. Copy-on-write: the very same
 * object comes back when nothing changed. Relational predicates are rewritten
 * by the related table when it translates them.
 */
export function rewritePatterns(
  filter: FilterExpr,
  meta: TableMetadata,
  fieldOf: (key: string) => TDbFieldMeta | undefined = (key) => meta.descriptorByPath.get(key),
): FilterExpr {
  if (!isPlainObject(filter)) return filter;
  let out: Record<string, unknown> | undefined;
  let rest: FilterExpr[] | undefined;
  for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
    let next = value;
    if (key === "$and" || key === "$or") {
      if (Array.isArray(value)) {
        next = mapItems(value as FilterExpr[], (f) => rewritePatterns(f, meta, fieldOf));
      }
    } else if (key === "$not") {
      next = rewritePatterns(value as FilterExpr, meta, fieldOf);
    } else if (!key.startsWith("$")) {
      const fd = fieldOf(key);
      const op = fd && isIntegerTextField(meta, fd) ? INTEGER_REGEX_OP : "$regex";
      const entry = rewriteEntry(key, value, op);
      next = entry.value;
      if (entry.rest?.length) (rest ??= []).push(...entry.rest);
    }
    if (next !== value) {
      out ??= { ...(filter as Record<string, unknown>) };
      if (isPlainObject(next) && Object.keys(next).length === 0 && !key.startsWith("$")) {
        delete out[key];
      } else out[key] = next;
    }
  }
  if (!rest) return (out ?? filter) as FilterExpr;
  if (Object.keys(out!).length > 0) rest.unshift(out as FilterExpr);
  return (rest.length === 1 ? rest[0] : { $and: rest }) as FilterExpr;
}
