import { splitUrlSegments } from "@uniqu/url";
import { httpKind, Query } from "@moostjs/event-http";
import { current } from "@wooksjs/event-core";
import { Resolve } from "moost";

import { invalidQuery } from "./http-errors";

/** The query string of a `/one` request, split by {@link splitOneQuery}. */
export interface TOneQuery {
  /** The `$` controls, as the `@uniqu/url` grammar reads them. */
  controls: string;
  /** Everything else: `field=value` pairs, as `URLSearchParams` reads them. */
  fields: string;
}

/**
 * Splits a `/one` URL's query string. Key values are not in the query grammar
 * (`code=a)b`), so they end at the next `&` whatever they hold; a part
 * starting with `$` is a control and ends where the grammar ends it: a
 * `$with=posts(status=a&$limit=3)` stays whole.
 */
export function splitOneQuery(url: string): TOneQuery {
  const controls: string[] = [];
  const fields: string[] = [];
  const query = url.indexOf("?");
  // The grammar's own segments from `at` on, kept while they stay the ones a split at `at` gives
  let ahead: string[] | undefined;
  let next = 0;
  for (let at = query < 0 ? url.length : query + 1; at < url.length;) {
    const amp = url.indexOf("&", at);
    let part = url.slice(at, amp < 0 ? url.length : amp);
    const control = CONTROL_START.test(part);
    if (!GROUPING.test(part)) {
      next++;
    } else if (control) {
      // Only a bracket or a quote carries a control past the `&`
      if (!ahead) {
        ahead = splitUrlSegments(url.slice(at));
        next = 0;
      }
      part = ahead[next++]!;
    } else {
      ahead = undefined;
    }
    if (part) (control ? controls : fields).push(part);
    at += part.length + 1;
  }
  return { controls: controls.join("&"), fields: fields.join("&") };
}

const CONTROL_START = /^(?:\$|%24)/;
const GROUPING = /[()']/;

/**
 * `@Query()` of a route taking a row's key as `?field=value`: the pairs beside
 * the controls ({@link splitOneQuery}) — a field a `$with(...)` filters by is
 * not one of them. A field given twice is a 400.
 */
export function OneIdQuery(): ParameterDecorator {
  const resolve = Resolve(() => {
    const { fields } = splitOneQuery(current().get(httpKind.keys.req).url ?? "");
    const out = Object.create(null) as Record<string, string>;
    for (const [key, value] of new URLSearchParams(fields)) {
      if (key in out) throw invalidQuery(key, `Duplicate key "${key}"`);
      out[key] = value;
    }
    return out;
  }, "Query");
  return (target, key, index) => {
    Query()(target, key, index);
    resolve(target, key!, index);
  };
}
