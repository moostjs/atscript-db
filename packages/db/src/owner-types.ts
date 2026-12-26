import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import type { AtscriptDbTable } from "./table/db-table";
import type { AtscriptDbView } from "./table/db-view";
import type { ROW_METHODS } from "./table/db-readable";

/**
 * The names of the owner fields of a type (`@db.table.ownedBy`), from its
 * type-only `static __owner`; `never` for a type without one.
 */
export type OwnerKeyOf<T> = 0 extends 1 & T
  ? never
  : T extends { __owner: infer O extends string }
    ? string extends O
      ? never
      : O
    : never;

/** An owner as `of()` takes it where the types do not know the owner fields. */
export type TDbOwner = string | number | Readonly<Record<string, string | number>>;

type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;

type OwnRow<T> = T extends { __ownProps: infer P } ? P : never;

/**
 * What `of()` of the table or view `T` takes: the value of its one owner
 * field, or an object with a value for each of several.
 */
export type OwnerOf<T> = [OwnerKeyOf<T>] extends [never]
  ? TDbOwner
  : true extends IsUnion<OwnerKeyOf<T>>
    ? { readonly [K in OwnerKeyOf<T>]: K extends keyof OwnRow<T> ? OwnRow<T>[K] : string | number }
    : OwnerKeyOf<T> extends keyof OwnRow<T>
      ? OwnRow<T>[OwnerKeyOf<T>]
      : string | number;

/** A type whose rows belong to an owner. */
export type TOwnedType = TAtscriptAnnotatedType & { __owner: string };

/**
 * `T` when its rows belong to an owner, else `never` (also for an untyped one,
 * `any`): the argument of an overload for such types. As a constraint of the
 * overload it would refuse `typeof space.getTable<typeof Model>` for the others.
 */
export type TOwned<T> = 0 extends 1 & T ? never : [T] extends [TOwnedType] ? T : never;

/** Each method that reads or writes rows, as something that cannot be called. */
type NoRows = { [K in (typeof ROW_METHODS)[number]]: never };

/**
 * A table with an owner as `DbSpace.getTable` returns it: it describes the
 * table, `of(owner)` and `ofAll()` give its rows. Calling a method that needs
 * rows is a type error, and throws `OWNER_MISSING` when it runs.
 */
export type OwnedDbTable<T extends TAtscriptAnnotatedType = TAtscriptAnnotatedType> =
  // (a type cast to `never` says nothing about owners)
  [T] extends [never] ? AtscriptDbTable<T> : AtscriptDbTable<T> & NoRows;

/** A view with an owner as `DbSpace.getView` returns it — see {@link OwnedDbTable}. */
export type OwnedDbView<T extends TAtscriptAnnotatedType = TAtscriptAnnotatedType> = [T] extends [
  never,
]
  ? AtscriptDbView<T>
  : AtscriptDbView<T> & NoRows;
