import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import { DbError } from "../db-error";
import type { TDbForeignKey } from "../types";

/** The annotation that makes a table insert-only. */
export type TInsertOnlyBy = "db.mongo.timeseries" | "db.table.appendOnly";

/** What a write asks that an insert-only table may not take. */
export type TInsertOnlyWrite =
  | "update"
  | "deleteOne"
  | "deleteMany"
  | "ignore"
  | "readBack"
  /** Any part in a nested write. */
  | "nested"
  /** A nested write that changes or removes its rows. */
  | "nestedChange"
  | "transaction";

/** What each kind of insert-only table refuses, and why; a write not listed is taken. */
const REFUSED: Record<TInsertOnlyBy, { readonly [write in TInsertOnlyWrite]?: string }> = {
  "db.mongo.timeseries": {
    update: "its rows are not updated or replaced",
    ignore: "an insert cannot ignore conflicts, as the rows have no unique key",
    readBack: "an inserted row cannot be read back, as it has no key",
    deleteOne: "a row has no id to be deleted by",
    nested: "its rows and related rows are written on their own, not in one nested write",
    transaction: "it cannot be written inside a transaction",
  },
  "db.table.appendOnly": {
    update: "its rows are not updated or replaced",
    deleteOne: "its rows are not deleted",
    deleteMany: "its rows are not deleted",
    nestedChange: "a nested write may insert its rows, not change or remove them",
  },
};

/** What to call instead — in the error's own message only: over HTTP there is no such call. */
const WAY_OUT: Partial<Record<TInsertOnlyBy, { readonly [write in TInsertOnlyWrite]?: string }>> = {
  "db.mongo.timeseries": {
    update: "delete them by filter and insert them again",
    deleteOne: "use deleteMany(filter)",
  },
};

/**
 * The one rule of an insert-only table: throws `INSERT_ONLY` (at `path`) when
 * a table made one `by` its annotation does not take `write`.
 */
export function assertInsertOnly(
  tableName: string,
  by: TInsertOnlyBy | undefined,
  write: TInsertOnlyWrite,
  path = "",
): void {
  const reason = by && REFUSED[by][write];
  if (!reason) return;
  const message = `Table "${tableName}" is insert-only (@${by}): ${reason}`;
  const wayOut = WAY_OUT[by]?.[write];
  throw new DbError("INSERT_ONLY", [{ path, message }], wayOut && `${message} — ${wayOut}`);
}

/** Referential actions that change or remove the rows holding the key. */
export const WRITING_ACTIONS: ReadonlySet<string | undefined> = new Set([
  "cascade",
  "setNull",
  "setDefault",
]);

/** Why an append-only table takes no such action on a foreign key of its own. */
export function appendOnlyActionProblem(field: string, name: string, action: string): string {
  return (
    `Field "${field}": @db.rel.${name} "${action}" would change or remove the rows of a ` +
    `@db.table.appendOnly table — use "restrict"`
  );
}

/** What contradicts `@db.table.appendOnly` on the interface. */
export const APPEND_ONLY_DROP =
  "@db.table.appendOnly cannot coexist with @db.sync.method 'drop' — a sync would delete the rows; use 'recreate'";
export const APPEND_ONLY_SERIES =
  "@db.table.appendOnly cannot coexist with @db.mongo.timeseries — a time series is insert-only by itself, and its rows can be deleted by filter";

/**
 * The annotation that makes the table of `type` insert-only, if any.
 * @throws what the compiler refuses together with `@db.table.appendOnly`, for
 *   a type it has not checked as a whole.
 */
export function insertOnlyBy(
  type: TAtscriptAnnotatedType,
  foreignKeys: Iterable<TDbForeignKey>,
): TInsertOnlyBy | undefined {
  const metadata = type.metadata as unknown as ReadonlyMap<string, unknown>;
  const series = metadata.has("db.mongo.timeseries");
  if (!metadata.has("db.table.appendOnly")) return series ? "db.mongo.timeseries" : undefined;
  if (series) throw new Error(APPEND_ONLY_SERIES);
  if (metadata.get("db.sync.method") === "drop") throw new Error(APPEND_ONLY_DROP);
  for (const fk of foreignKeys) {
    for (const name of ["onDelete", "onUpdate"] as const) {
      if (WRITING_ACTIONS.has(fk[name])) {
        throw new Error(appendOnlyActionProblem(fk.fields.join(", "), name, fk[name]!));
      }
    }
  }
  return "db.table.appendOnly";
}
