import {
  serializeAnnotatedType,
  type TAtscriptAnnotatedType,
  type TSerializeOptions,
  type TSerializedAnnotatedType,
} from "@atscript/typescript/utils";

import { hostComputeInputs } from "../query/host-select";
import { NUMBER_FORMAT_DB_KEYS } from "../shared/consts";
import { writableViewReadOnlyFields } from "../shared/view-entry";
import { applyTerminalRefs } from "./terminal-ref";

/**
 * The serialize options of the type `/meta` and `/meta/form/:name` serve —
 * what moost-db's `getSerializeOptions()` returns unless a controller
 * overrides it. Browser-safe. Returns a new object on every call.
 *
 * `refDepth: 0.5` is intentionally static — independent of `@db.depth.limit`
 * (which is a security guard on nested writes, not a serialization policy).
 * The shallow shape emits `{ field, type: { id, metadata } }` for every FK,
 * which carries the target's `db.http.path` so clients can resolve value-help
 * URLs and lazy-fetch target `/meta` when deeper structure is needed. Nav
 * props (`@db.rel.from` / `@db.rel.to` / `@db.rel.via`) carry only a plain
 * `ref` (`field: ""`) and their bodies always expand fully regardless of
 * `refDepth` — the write-payload shape clients need is unaffected.
 *
 * Annotation whitelist: keeps every non-`db.*` key (`meta.*`, `expect.*`,
 * `normalize.*` — db-client's preflight normalizes with it), `db.rel.*`, the `db.*`
 * keys the shared db validator plugin reads in db-client (`db.json`, `db.encrypted`,
 * `db.patch.strategy`, `db.default*`, `db.onUpdate.now` / `.inc`, `db.column.version`
 * and `.token`, `db.column.derived`) and the client-facing `db.http.path` /
 * `db.writeOnly` / `db.sort.nulls` and the quantity keys a UI formats a number with
 * (`db.amount.currency` / `.ref`, `db.unit` / `.ref`, `db.column.precision`), and
 * the computed-view-field markers (`db.compute` as `true`, `db.compute.host` as
 * its input list, since 0.1.205); strips every other `db.*` (table, column,
 * index, etc.). A custom whitelist composed
 * from these options must keep the validator keys, or client preflight
 * diverges from the server.
 *
 * @since 0.1.197
 */
export function metaSerializeOptions(): TSerializeOptions {
  return { refDepth: 0.5, processAnnotation: metaAnnotation };
}

/** The `db.*` keys `/meta` keeps one by one, besides the `db.rel.*` and `db.default*` prefixes. */
const META_DB_KEYS: ReadonlySet<string> = new Set([
  "db.json",
  // Where the merge strategy applies (`mergeStrategyPaths`): an
  // encrypted field, like a JSON one, is written as one value.
  "db.encrypted",
  "db.patch.strategy",
  "db.onUpdate.now",
  "db.onUpdate.inc",
  "db.http.path",
  // Clients need the write-only marker: forms render set-only inputs,
  // validators accept the field in writes and never expect it in reads.
  "db.writeOnly",
  // Server-managed: the db-client validator lets insert/replace omit
  // them (and rejects $inc/$dec/$mul on a derived one) only when it
  // can see the annotation.
  "db.column.version",
  // (since 0.1.196) a client lifts a string version only on a token column
  "db.column.version.token",
  "db.column.derived",
  // A field's default NULL placement in sorts: UIs show it next to the sort.
  "db.sort.nulls",
  ...NUMBER_FORMAT_DB_KEYS,
]);

/**
 * The `/meta` annotation whitelist of {@link metaSerializeOptions}: keeps every
 * non-`db.*` key, `db.rel.*`, `db.default*` and {@link META_DB_KEYS}, plus a
 * computed view column's marker (since 0.1.205): `db.compute` as `true` (no
 * expression tree on the wire), `db.compute.host` as its input list (`[]` for
 * a bare marker) — a host of the served view (a browser client included)
 * computes the field from it.
 */
const metaAnnotation: NonNullable<TSerializeOptions["processAnnotation"]> = ({ key, value }) => {
  if (key === "db.compute") return { key, value: true };
  if (key === "db.compute.host") return { key, value: [...hostComputeInputs(value)] };
  return !key.startsWith("db.") ||
    key.startsWith("db.rel.") ||
    key.startsWith("db.default") ||
    META_DB_KEYS.has(key)
    ? { key, value }
    : undefined;
};

/**
 * The serialized type `/meta` and `/meta/form/:name` serve for `type`:
 * `serializeAnnotatedType` with `options` (default
 * {@link metaSerializeOptions}), then every reference chain re-pointed to its
 * terminal field, inheriting the `db.rel.FK` value-help marker through the
 * chain ({@link applyTerminalRefs}). A `@db.view.writable` view's own
 * fields are served with `@meta.readonly` (since 0.1.205). Browser-safe: a
 * client that builds `/meta` itself (e.g. an implementation of db-client's
 * `ClientLike`) uses it so its output matches the server's.
 *
 * @since 0.1.197
 */
export function serializeMetaType(
  type: TAtscriptAnnotatedType,
  options: TSerializeOptions = metaSerializeOptions(),
): TSerializedAnnotatedType {
  const served = withReadOnlyMarkers(type, options);
  return applyTerminalRefs(serializeAnnotatedType(type, served), type, served);
}

const READ_ONLY: Readonly<Record<string, unknown>> = Object.freeze({ "meta.readonly": true });

/**
 * A `@db.view.writable` view's own fields ({@link writableViewReadOnlyFields})
 * served with `@meta.readonly` (since 0.1.205), under `options`' own
 * overrides: forms and preflight treat them as read-only, while the fields
 * inherited from the table serve the table's props unchanged.
 */
function withReadOnlyMarkers(
  type: TAtscriptAnnotatedType,
  options: TSerializeOptions,
): TSerializeOptions {
  const names = writableViewReadOnlyFields(type);
  if (names.size === 0 || type.type.kind !== "object") return options;
  const props = type.type.props;
  const nodes = new Set([...names].map((name) => props.get(name)));
  const own = options.annotationOverrides;
  return {
    ...options,
    annotationOverrides: (t) => {
      const theirs = own?.(t);
      if (!nodes.has(t)) return theirs;
      return theirs ? { ...READ_ONLY, ...theirs } : READ_ONLY;
    },
  };
}
