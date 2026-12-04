/**
 * The annotations whose field the server writes on every update — the write
 * sets `@db.onUpdate.now` to the current time and increments
 * `@db.onUpdate.inc` — so a client value is overwritten (now) or dropped
 * (inc). Dependency-free: UI and plugin code can import it from
 * `@atscript/db/validator` without pulling the compiler into a bundle.
 * @since 0.1.163
 */
export const SERVER_STAMPED_ON_UPDATE_KEYS: ReadonlySet<string> = new Set([
  "db.onUpdate.now",
  "db.onUpdate.inc",
]);

/**
 * Whether a field's metadata marks it as stamped by the server on every
 * update (`@db.onUpdate.now` or `@db.onUpdate.inc`) — e.g. to render it
 * read-only in an edit form.
 * @since 0.1.163
 */
export function isServerStampedOnUpdate(metadata: { has(key: string): boolean }): boolean {
  for (const key of SERVER_STAMPED_ON_UPDATE_KEYS) {
    if (metadata.has(key)) return true;
  }
  return false;
}

/**
 * The annotations whose column the database fills when an insert leaves it
 * out — `@db.default <value>`, `.increment`, `.uuid`, `.now` and `.store` —
 * so the field is optional on insert whatever its type says.
 * Dependency-free, like {@link SERVER_STAMPED_ON_UPDATE_KEYS}.
 * @since 0.1.210
 */
export const DEFAULTED_ON_INSERT_KEYS: ReadonlySet<string> = new Set([
  "db.default",
  "db.default.increment",
  "db.default.uuid",
  "db.default.now",
  "db.default.store",
]);

/**
 * Whether a field's metadata gives its column a database default
 * (`@db.default*`), so an insert may leave it out — e.g. to keep it optional
 * and unset on a create form.
 * @since 0.1.210
 */
export function isDefaultedOnInsert(metadata: { has(key: string): boolean }): boolean {
  for (const key of DEFAULTED_ON_INSERT_KEYS) {
    if (metadata.has(key)) return true;
  }
  return false;
}

/** @internal The create-only key of {@link WRITABLE_KEYS} — the one spelling every reader uses. */
export const CREATE_ONLY_KEY = "db.writable.create";

/** @internal The update-only key of {@link WRITABLE_KEYS} — the one spelling every reader uses. */
export const UPDATE_ONLY_KEY = "db.writable.update";

/**
 * The write-lifecycle annotations: `@db.writable.create` (set by the insert,
 * never changed after) and `@db.writable.update` (never set by the insert,
 * written by updates). A field without either is written both ways.
 * Dependency-free, like {@link SERVER_STAMPED_ON_UPDATE_KEYS}.
 * @since 0.1.213
 */
export const WRITABLE_KEYS: ReadonlySet<string> = new Set([CREATE_ONLY_KEY, UPDATE_ONLY_KEY]);

/**
 * Whether a field's metadata lets a `write` set it: an insert writes every
 * field but a `@db.writable.update` one, an update (patch or replace) every
 * field but a `@db.writable.create` one — e.g. to render the field read-only
 * on a create or an edit form.
 * @since 0.1.213
 */
export function writableIn(
  metadata: { has(key: string): boolean },
  write: "insert" | "update",
): boolean {
  return !metadata.has(write === "insert" ? UPDATE_ONLY_KEY : CREATE_ONLY_KEY);
}
