import { isPlainObject } from "@atscript/db";

import { invalidQuery } from "./http-errors";

/** More than an address holds: these limits are met by a query in a body only. */
const MAX_CONDITIONS = 5000;
/** SQLite binds 32,766 values in a statement. */
const MAX_VALUES = 30_000;

/**
 * Refuses a parsed query with more conditions than are worth checking — one
 * request would keep the server busy for seconds — or more values than every
 * database takes.
 */
export function assertQuerySize(parsed: { filter?: unknown; controls?: unknown }): void {
  let conditions = 0;
  let values = 0;
  const count = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) count(item);
    } else if (isPlainObject(node)) {
      for (const key in node) {
        if (!key.startsWith("$")) conditions++;
        count(node[key]);
      }
    } else {
      values++;
    }
  };
  count(parsed.filter);
  count(parsed.controls);
  if (conditions > MAX_CONDITIONS) {
    throw invalidQuery("", `A query may have at most ${MAX_CONDITIONS} conditions`);
  }
  if (values > MAX_VALUES) {
    throw invalidQuery("", `A query may have at most ${MAX_VALUES} values`);
  }
}
