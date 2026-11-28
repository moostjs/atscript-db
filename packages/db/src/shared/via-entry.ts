/**
 * How a nested write treats each `@db.rel.via` (M:N) entry — the one
 * classification the nested writer applies and the `@db.depth.limit` gate
 * counts levels by (since 0.1.199).
 */

/**
 * The operations a `@db.rel.via` entry is applied with: an insert's array
 * (`insert`), a replace's array (`replace`), or the patch operator it is
 * listed under (`$insert` → `insert`, …) — in the order the nested writer
 * lists their entries.
 */
export const VIA_ENTRY_OPS = ["replace", "insert", "update", "upsert", "remove"] as const;

/** One of {@link VIA_ENTRY_OPS}. */
export type TViaEntryOp = (typeof VIA_ENTRY_OPS)[number];

/** The write an entry makes to its target table: a row inserted, replaced or patched. */
export type TViaEntryWrite = "insert" | "replace" | "patch";

/**
 * Whether a `@db.rel.via` entry names an EXISTING target: it carries the
 * whole primary key of the target table (`targetPK`, the table's own
 * `primaryKeys`). A target without a primary key has no existing entries.
 */
export function isExistingTarget(
  rec: Record<string, unknown>,
  targetPK: readonly string[],
): boolean {
  return targetPK.length > 0 && targetPK.every((f) => rec[f] !== undefined && rec[f] !== null);
}

/**
 * The write a nested write makes to the target row of a `@db.rel.via` entry
 * applied with `op` — `undefined` when it only links the existing row the
 * entry's key names (or unlinks it):
 * - `insert` (an insert's array, `$insert`): an existing target is linked
 *   only, its other fields are not written; any other entry is inserted;
 * - `replace` (a replace's array, `$replace`): an existing target carrying
 *   fields besides its key is replaced, a key-only one linked; any other
 *   entry is inserted;
 * - `update` (`$update`): the linked target is patched;
 * - `upsert` (`$upsert`): an existing target is patched, any other entry inserted;
 * - `remove` (`$remove`): the link is removed, the target is not written.
 */
export function viaEntryWrite(
  op: TViaEntryOp,
  rec: Record<string, unknown>,
  targetPK: readonly string[],
): TViaEntryWrite | undefined {
  if (op === "remove") return undefined;
  if (op === "update") return "patch";
  if (!isExistingTarget(rec, targetPK)) return "insert";
  if (op === "upsert") return "patch";
  if (op === "replace" && Object.keys(rec).some((k) => !targetPK.includes(k))) return "replace";
  return undefined;
}
