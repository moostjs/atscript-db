import type { FilterExpr } from "@uniqu/core";

import type { BaseDbAdapter } from "../base-adapter";
import { DbError } from "../db-error";
import type { TFieldOps } from "../ops";
import { sameKey } from "../shared/keys";
import type { DbQuery, TDbNativePatchItem } from "../types";

/**
 * The guard around the adapter of a table with an owner
 * (`@db.table.ownedBy`). Every statement of a table is a call of its
 * adapter, so this is the one place that decides whose rows it reaches:
 *
 * - on a table bound to an owner (`of()`), each read, change and delete gets
 *   the owner added to its filter, and each written row must hold it;
 * - on the table itself, whose rows nobody named yet, they are refused.
 *
 * It works by lists. A member of the adapter that is in none of them — SQL
 * of your own, the driver, a method a later version adds — is refused, never
 * passed on. An adapter can name members of its own that reach no rows
 * (`membersWithoutRows()`).
 */

/** The owner on the physical rows of one table. */
export interface TStoredOwner {
  /** Matches the rows of the owner. */
  readonly filter: FilterExpr;
  /** The owner's columns: what each holds, and its field. */
  readonly columns: ReadonlyMap<string, { value: unknown; path: string; keptByReplace: boolean }>;
}

type TArgs = unknown[];

/** The place of the query in the arguments of each read. */
const READS: Readonly<Record<string, number>> = {
  findOne: 0,
  findMany: 0,
  findManyWithCount: 0,
  findManyPerPartition: 0,
  count: 0,
  aggregate: 0,
  search: 1,
  searchWithCount: 1,
  vectorSearch: 1,
  vectorSearchWithCount: 1,
  geoSearch: 1,
  geoSearchWithCount: 1,
};

/** What each write does with its arguments once the owner is in `filter`. */
const WRITES: Readonly<Record<string, (args: TArgs, owner: TStoredOwner) => TArgs>> = {
  insertOne: (args, owner) => {
    assertOwned(args[0] as TRow, owner);
    return args;
  },
  insertMany: insertRows,
  insertManyIgnore: insertRows,
  replaceOne: ([filter, row, ...rest], owner) => {
    assertOwned(row as TRow, owner, true);
    return [ownedFilter(filter, owner), row, ...rest];
  },
  replaceMany: ([filter, row, ...rest], owner) => {
    assertOwned(row as TRow, owner, true);
    return [ownedFilter(filter, owner), row, ...rest];
  },
  updateOne: change,
  updateMany: change,
  nativePatch: change,
  nativePatchMany: change,
  nativePatchBatch: ([items], owner) => [
    (items as readonly TDbNativePatchItem[]).map((item) => {
      const [filter] = change([item.filter, item.patch, item.ops], owner);
      return { ...item, filter };
    }),
  ],
  deleteOne: ([filter, ...rest], owner) => [ownedFilter(filter, owner), ...rest],
  deleteMany: ([filter, ...rest], owner) => [ownedFilter(filter, owner), ...rest],
};

/**
 * What the guard passes on: questions about the adapter, transactions, and
 * what creates the table without reading or losing a row of it.
 */
const PASSED: ReadonlySet<string> = new Set([
  // transactions
  "withTransaction",
  "isInTransaction",
  "inTransactionScope",
  "isolationLevels",
  // capabilities
  "aggregateFns",
  "calendarBucketUnits",
  "canFilterField",
  "canSortField",
  "enforcesForeignKeyExistence",
  "filterOps",
  "getSearchIndexes",
  "isGeoSearchable",
  "isSearchable",
  "isVectorSearchable",
  "nativeDefaultFns",
  "sharesStoreWith",
  "supportsAggregateExpressions",
  "supportsAggregateSearch",
  "supportsConditionalAggregates",
  "supportsDistinctFieldLists",
  "supportsInsertIgnore",
  "supportsNativeForeignKeys",
  "supportsNativePatch",
  "supportsNativeRelations",
  "supportsNativeValueDefaults",
  "supportsNativeViews",
  "supportsNestedAggregates",
  "supportsNestedObjects",
  "supportsNullsPlacement",
  "supportsReadLocks",
  "supportsRelationFilters",
  "supportsReplaceKeep",
  "supportsSearchSnippets",
  "supportsVersionTokens",
  "supportsWithInRead",
  "supportsWriteLimit",
  "viewCapabilities",
  "viewRenderRevision",
  "writeLimitIsAtomic",
  // values and names
  "exactComparand",
  "formatValue",
  "getValidatorPlugins",
  "prepareId",
  "resolveTableName",
  "setVerbose",
  // the table and its indexes; a materialized view's own query again
  "ensureTable",
  "syncIndexes",
  "refreshView",
]);

/** @internal How the guard treats a member of an adapter — read by its spec. */
export function guardedAs(name: string): "read" | "write" | "passed" | "refused" {
  if (Object.hasOwn(READS, name)) return "read";
  if (Object.hasOwn(WRITES, name)) return "write";
  return PASSED.has(name) ? "passed" : "refused";
}

/**
 * `adapter` as a table with an owner holds it. `owner` answers whose rows
 * the call may reach, or throws when nobody said it.
 */
export function guardAdapter<A extends BaseDbAdapter>(
  adapter: A,
  tableName: string,
  owner: () => TStoredOwner,
): A {
  const members = new Map<PropertyKey, unknown>();
  const harmless = new Set(adapter.membersWithoutRows());
  const guard = (name: string, member: Function): unknown => {
    if (Object.hasOwn(READS, name)) {
      const at = READS[name]!;
      return (...args: TArgs) => {
        args[at] = ownedQuery(args[at] as DbQuery | undefined, owner());
        return member.apply(adapter, args);
      };
    }
    if (Object.hasOwn(WRITES, name)) {
      const own = WRITES[name]!;
      return (...args: TArgs) => member.apply(adapter, own(args, owner()));
    }
    return member.bind(adapter);
  };
  return new Proxy(adapter, {
    get(target, name) {
      if (typeof name === "symbol" || name === "constructor") return Reflect.get(target, name);
      if (members.has(name)) return members.get(name);
      const member: unknown = Reflect.get(target, name, target);
      if (member === undefined) return undefined;
      const known = typeof member === "function" && guardedAs(name) !== "refused";
      if (!known && !harmless.has(name)) {
        if (name in Object.prototype) return member;
        throw new DbError("OWNER_MISSING", [
          {
            path: "",
            message:
              `"${name}" of the adapter behind "${tableName}" reaches the rows of every owner — ` +
              `take the adapter of ofAll()`,
          },
        ]);
      }
      if (typeof member !== "function") return member;
      const guarded = guard(name, member);
      members.set(name, guarded);
      return guarded;
    },
    set() {
      throw new Error(`The adapter behind "${tableName}" cannot be changed through its guard`);
    },
  });
}

type TRow = Record<string, unknown>;

function ownedFilter(filter: unknown, owner: TStoredOwner): FilterExpr {
  const own = filter as TRow | null | undefined;
  if (own === null || own === undefined || Object.keys(own).length === 0) return owner.filter;
  return { $and: [owner.filter, own as FilterExpr] } as FilterExpr;
}

function ownedQuery(query: DbQuery | undefined, owner: TStoredOwner): DbQuery {
  return { controls: {}, ...query, filter: ownedFilter(query?.filter, owner) } as DbQuery;
}

function insertRows(args: TArgs, owner: TStoredOwner): TArgs {
  for (const row of args[0] as readonly TRow[]) assertOwned(row, owner);
  return args;
}

/** An update or a patch: `[filter, data, ops, …]` — its data must not touch the owner. */
function change([filter, data, ops, ...rest]: TArgs, owner: TStoredOwner): TArgs {
  const { inc, mul } = (ops ?? {}) as TFieldOps;
  for (const part of [data, inc, mul]) {
    for (const key in part as TRow | undefined) {
      const dot = key.indexOf(".");
      const column = dot === -1 ? key : key.slice(0, dot);
      const own = owner.columns.get(column);
      if (own) throw ownerMismatch(own.path);
    }
  }
  return [ownedFilter(filter, owner), data, ops, ...rest];
}

/** A row about to be stored must hold the owner. */
function assertOwned(row: TRow, owner: TStoredOwner, replace = false): void {
  for (const [column, { value, path, keptByReplace }] of owner.columns) {
    if (sameKey(row[column], value)) continue;
    if (replace && keptByReplace && row[column] === undefined) continue;
    throw ownerMismatch(path);
  }
}

/** A write that names another owner than the one the table is bound to. */
export function ownerMismatch(path: string): DbError {
  return new DbError("OWNER_MISMATCH", [
    {
      path,
      message: `"${path.replace(/^\[\d+\]\./, "")}" names another owner than the one these rows belong to`,
    },
  ]);
}

/** A row whose owner field holds no owner that `of()` can take. */
export function noOwner(path: string): DbError {
  return new DbError("OWNER_MISMATCH", [
    {
      path,
      message: `"${path.replace(/^\[\d+\]\./, "")}" names no owner: it is empty, has blanks around it or is no valid Unicode`,
    },
  ]);
}
