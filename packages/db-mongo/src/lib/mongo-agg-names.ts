import {
  UniquSelect,
  type AtscriptExprNode,
  type DbControls,
  type DbQuery,
  type FilterExpr,
} from "@atscript/db";
import { type AggregateExpr, resolveAlias } from "@atscript/db/agg";

/**
 * Prefix of the names a pipeline gives results whose own name has a dot.
 * Reserved: no alias of a query starts with it.
 */
const SAFE_PREFIX = "__as_";

type TRename = (name: string) => string;
const asIs: TRename = (name) => name;

/**
 * An aggregate with every computed column (of both levels) under a name a
 * `$group` accepts: the default name of a result over a nested field has a
 * dot (`min_address.zip`), which a pipeline refuses or reads as a path.
 * `restore` gives the rows their names back — as literal keys, never nested.
 * A query without such a name is returned as it is, without `restore`.
 */
export function withSafeNames(query: DbQuery): {
  query: DbQuery;
  restore?: (rows: Array<Record<string, unknown>>) => void;
} {
  const controls = query.controls;
  const inner = controls?.$from as DbControls | undefined;
  const innerNames = dottedAliases(inner);
  const ownNames = dottedAliases(controls);
  if (innerNames.length === 0 && ownNames.length === 0) return { query };

  const safe = new Map<string, string>();
  for (const alias of [...innerNames, ...ownNames]) {
    if (!safe.has(alias)) safe.set(alias, `${SAFE_PREFIX}${safe.size}`);
  }
  // The outer level reads inner columns; its result columns are its aliases and its group keys.
  const renames = (names: readonly string[], other: TRename): TRename => {
    const own = new Set(names);
    return (name) => (own.has(name) ? safe.get(name)! : other(name));
  };
  const read = renames(innerNames, asIs);
  const made = renames(ownNames, read);
  const next = renameLevel(controls, read, made);
  if (inner) next.$from = renameLevel(inner, asIs, read);

  const keys = (controls.$groupBy ?? []) as string[];
  const restored = [...ownNames, ...keys.filter((key) => innerNames.includes(key))];
  return {
    query: { ...query, controls: next },
    restore: (rows) => {
      for (const row of rows) {
        for (const name of restored) {
          const key = made(name);
          if (!Object.hasOwn(row, key)) continue;
          row[name] = row[key];
          delete row[key];
        }
      }
    },
  };
}

function dottedAliases(controls: DbControls | undefined): string[] {
  return (controls?.$select?.computedAliases ?? []).filter((alias) => alias.includes("."));
}

/** One level's controls: `read` renames the columns of its source rows, `made` its result columns. */
function renameLevel(controls: DbControls, read: TRename, made: TRename): DbControls {
  const { $select: select, $sort, $nulls, $having } = controls;
  return {
    ...controls,
    $groupBy: (controls.$groupBy as string[] | undefined)?.map(read),
    $select: select && renameSelect(select, read, made),
    $sort: $sort && renameKeys($sort, made),
    $nulls: $nulls && renameKeys($nulls, made),
    $having: $having && renameFilter($having, made),
  } as DbControls;
}

function renameSelect(select: UniquSelect, read: TRename, made: TRename): UniquSelect {
  const where = <T extends { where?: FilterExpr }>(e: T): T =>
    e.where === undefined ? e : { ...e, where: renameFilter(e.where, read) };
  const raw: unknown[] = [
    ...(select.asArray ?? []).map(made),
    ...(select.aggregates ?? []).map((e: AggregateExpr) => ({
      ...e,
      $as: made(resolveAlias(e)),
      $field: typeof e.$field === "string" ? read(e.$field) : e.$field.map(read),
      ...(e.$where !== undefined && { $where: renameFilter(e.$where as FilterExpr, read) }),
    })),
    ...(select.firstLast ?? []).map((e) => ({
      $fn: e.fn,
      $field: read(e.column),
      $as: made(e.alias),
    })),
  ];
  return new UniquSelect(
    raw as ConstructorParameters<typeof UniquSelect>[0],
    undefined,
    select.buckets?.map((b) => ({ ...b, field: read(b.field) })),
    {
      exprAggregates: select.exprAggregates?.map((e) =>
        where({ ...e, expr: renameExpr(e.expr, read), names: e.names.map(read) }),
      ),
      exprs: select.exprs?.map((e) => ({
        ...e,
        expr: renameExpr(e.expr, made),
        names: e.names.map(made),
      })),
      rowOrder: select.rowOrder?.map((k) => ({ ...k, column: read(k.column) })),
      sources: new Map([...select.sources].map(([column, fd]) => [read(column), fd])),
    },
  );
}

function renameKeys<T extends object>(map: T, rename: TRename): T {
  return Object.fromEntries(Object.entries(map).map(([key, value]) => [rename(key), value])) as T;
}

/** A condition with its column names renamed. */
function renameFilter(filter: FilterExpr, rename: TRename): FilterExpr {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
    if (key === "$and" || key === "$or") {
      out[key] = (value as FilterExpr[]).map((child) => renameFilter(child, rename));
    } else if (key === "$not") {
      out[key] = renameFilter(value as FilterExpr, rename);
    } else {
      out[rename(key)] = value;
    }
  }
  return out as FilterExpr;
}

function renameExpr(node: AtscriptExprNode, rename: TRename): AtscriptExprNode {
  if (typeof node === "number") return node;
  if ("field" in node) return { ...node, field: rename(node.field) };
  return { ...node, args: node.args.map((arg) => renameExpr(arg, rename)) } as AtscriptExprNode;
}
