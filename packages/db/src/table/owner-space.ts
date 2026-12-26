import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import type { AtscriptDbReadable } from "./db-readable";
import type { DbSpace } from "./db-space";
import type { AtscriptDbTable } from "./db-table";
import type { AtscriptDbView } from "./db-view";
import { namedOwner, ownerError, ownershipOf, type TRowOwner } from "./ownership";

/**
 * A database space for the rows of one owner — made by {@link DbSpace.of}.
 * Its tables and views are bound to the owner already, and so are the related
 * rows of the others: give it to a job or a service that works for one
 * customer. A table without an owner gives all its rows — that of the
 * customers themselves too.
 */
export class DbOwnerSpace {
  private readonly _owner: TRowOwner;
  private readonly _tables = new Map<TAtscriptAnnotatedType, AtscriptDbReadable>();

  constructor(
    private readonly _space: DbSpace,
    owner: Readonly<Record<string, string | number>>,
  ) {
    this._owner = namedOwner(owner);
  }

  /** The table or view of `type`, bound to the owner — see {@link getTable}. */
  get<T extends TAtscriptAnnotatedType>(type: T): AtscriptDbReadable<T> {
    return this._bound(type, () => this._space.get(type));
  }

  /**
   * The table of `type`, bound to the owner. One without an owner of its own
   * answers as always; the relations it loads lead to the owner's rows.
   * @throws DbError `OWNER_INVALID` when the table belongs to other fields
   *   than this space's owner has.
   */
  getTable<T extends TAtscriptAnnotatedType>(type: T): AtscriptDbTable<T> {
    return this._bound(type, () => this._space.getTable(type)) as AtscriptDbTable<T>;
  }

  /** The view of `type`, bound to the owner — see {@link getTable}. */
  getView<T extends TAtscriptAnnotatedType>(type: T): AtscriptDbView<T> {
    return this._bound(type, () => this._space.getView(type)) as AtscriptDbView<T>;
  }

  private _bound<T extends TAtscriptAnnotatedType>(
    type: T,
    get: () => AtscriptDbReadable<T>,
  ): AtscriptDbReadable<T> {
    const table = get();
    let bound = this._tables.get(type);
    if (!bound) {
      const ownership = ownershipOf(type);
      const { names } = this._owner;
      if (
        ownership?.fields &&
        (ownership.fields.length !== names.length ||
          ownership.fields.some(({ name }) => !names.includes(name)))
      ) {
        throw ownerError(
          "OWNER_INVALID",
          `"${table.tableName}" belongs to ${ownership.fields.map((f) => `"${f.name}"`).join(", ")}, ` +
            `this space is bound by ${names.map((name) => `"${name}"`).join(", ")}`,
        );
      }
      bound = table._withOwner(this._owner) as AtscriptDbReadable;
      this._tables.set(type, bound);
    }
    return bound as AtscriptDbReadable<T>;
  }
}
