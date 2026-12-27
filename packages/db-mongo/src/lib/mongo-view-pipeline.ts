import {
  exactKindOf,
  isFieldRef,
  translateQueryTree,
  type AtscriptDbView,
  type AtscriptQueryFieldRef,
  type AtscriptQueryNode,
  type TViewColumnMapping,
  type TViewJoin,
  type TViewPick,
  type TViewReadPlan,
} from "@atscript/db";
import type { Document } from "mongodb";

import {
  asDecimal,
  asDoubleOrNull,
  buildAccumulator,
  distinctCountExpr,
  nullWhenEmpty,
} from "./mongo-accumulator";
import { anyCase, EQUALITY_OPS, smallLetters, SPELLING_PREFIX } from "./mongo-collation";
import { exactLiteral } from "./mongo-exact";
import { buildMongoFilter } from "./mongo-filter";
import { JOINED_PREFIX } from "./mongo-types";
import { exprToMongo, orNull, queryNodeToExpr } from "./mongo-view-expr";
import { seriesTimeDate } from "./timeseries";

/** Where a joined table's document lands (`$lookup.as`, then unwound). */
function joinedAs(table: string): string {
  return `${JOINED_PREFIX}${table}`;
}

/** Whether a column of a grouped view groups by, or counts, a text without letter case. */
const ignoresCase = (col: TViewColumnMapping): boolean =>
  col.collate === "nocase" && (!col.aggFn || col.aggFn === "countDistinct");

/** Where the value of a dimension is after `$group`: one of its spellings, if it ignores case. */
const dimensionPath = (col: TViewColumnMapping): string =>
  ignoresCase(col) ? SPELLING_PREFIX + col.viewColumn : `_id.${col.viewColumn}`;

/** Whether `@db.view.having` compares a column without letter case: it holds a text of its source. */
const comparesIgnoringCase = (col: TViewColumnMapping): boolean =>
  col.collate === "nocase" && (!col.aggFn || col.aggFn === "min" || col.aggFn === "max");

/** Whether a predicate of `view` compares a source field without letter case. */
const refIgnoresCase = (view: AtscriptDbView, ref: AtscriptQueryFieldRef): boolean =>
  view.resolveRefSource(ref).source.collate === "nocase";

/**
 * What a managed `view` groups by, counts or compares without letter case: the
 * view's columns, then the fields that its conditions name.
 */
export function ignoredCaseOf(view: AtscriptDbView): string[] {
  if (view.isExternal) return [];
  const columns = view.getViewColumnMappings();
  const { filter, having, joins } = view.viewPlan;
  const grouped = columns.some((col) => col.aggFn);
  const names = new Set(grouped ? columns.filter(ignoresCase).map((col) => col.viewColumn) : []);
  /** Calls `visit` with every field ref of a predicate. */
  const refsOf = (node: AtscriptQueryNode, visit: (ref: AtscriptQueryFieldRef) => void) =>
    translateQueryTree(node, (ref) => {
      visit(ref);
      return ref.field;
    });
  const conditions = [filter, ...joins.map((j) => j.condition), ...columns.map((c) => c.aggFilter)];
  for (const node of conditions) {
    if (!node) continue;
    refsOf(node, (ref) => {
      if (refIgnoresCase(view, ref)) names.add(`${view.resolveRefSource(ref).table}.${ref.field}`);
    });
  }
  if (having) {
    const byPath = new Map(columns.map((col) => [col.viewPath, col]));
    refsOf(having, (ref) => {
      const col = ref.type ? undefined : byPath.get(ref.field);
      if (col && comparesIgnoringCase(col)) names.add(col.viewColumn);
    });
  }
  return [...names];
}

/**
 * Builds the aggregation pipeline of a managed MongoDB view (created with
 * `viewOn: <entry collection>`):
 *
 * 1. per join, in declaration order: `$lookup` + `$unwind` (inner joins drop
 *    unmatched documents, left joins keep them — `preserveNullAndEmptyArrays`);
 * 2. `@db.view.filter` → `$match`;
 * 3. aggregates → `$group` (+ `$addFields` turning `countDistinct` sets into
 *    their sizes, + `@db.view.having` → `$match`) + `$project`, otherwise a
 *    flat `$project`. A conditional aggregate's predicate reads the same
 *    pipeline paths (SQL null semantics — `queryNodeToExpr`).
 *
 * Decimals and longs: the view keeps the stored `Decimal128`
 * / `Long` (the view's field formatters read them as text); a `sum` / `avg`
 * of one aggregates it as a `Decimal128` (exact); a `number` view column over
 * one projects a double; a predicate literal compared with one is a
 * `Decimal128`. An unconditional `sum` over no (non-null) value is null, as
 * in SQL — a conditional one stays 0 (SQL's `COALESCE(…, 0)`).
 *
 * The time of a time series stays the date it is stored as (the view's field
 * formatters read it as a number): a literal compared with it is a date, and
 * where it meets another field it is read as a number.
 *
 * All field paths are PHYSICAL document paths (`@db.column` renames), joined
 * tables live under `__joined_<scope>` — the physical collection, or the
 * `@db.alias` type name for an aliased join (`__joined_Manager`), whose
 * `$lookup.from` stays the physical collection.
 * `variant` renders a pruned read variant of the view
 * (`AtscriptDbView.readPlan`) instead of its full definition.
 * The entry collection and a `$lookup.from` may be views. A column whose source may be missing
 * (`nullable` mapping) reads as null, an object the view declares a part of
 * is rebuilt from that part; every other column is a plain path, so a
 * `$match` / `$sort` on the view can still push down to an index.
 */
export function buildViewPipeline(
  view: AtscriptDbView,
  variant?: Pick<TViewReadPlan, "plan" | "columns">,
): Document[] {
  const plan = variant?.plan ?? view.viewPlan;
  const columns = variant?.columns ?? view.getViewColumnMappings();
  const pipeline: Document[] = [];
  // A literal compared with a decimal / long source is a `Decimal128` (never
  // one inside a JSON value: stored as written). `op`: of a predicate rendered
  // as an expression, where a pattern stands for a text without letter case
  const literalOf = (ref: AtscriptQueryFieldRef, value: unknown, op?: string): unknown => {
    const { source } = view.resolveRefSource(ref);
    if (typeof value === "string" && op && EQUALITY_OPS.has(op) && source.collate === "nocase") {
      return anyCase(value);
    }
    if (source.timeSeriesTime) return seriesTimeLiteral(value, ref.field);
    return !source.inJsonValue && exactKindOf(source.designType)
      ? exactLiteral(value, ref.field)
      : value;
  };
  const isTime = (ref: AtscriptQueryFieldRef) =>
    view.resolveRefSource(ref).source.timeSeriesTime === true;

  // Path prefix of each table's fields in the pipeline document: `""` for
  // the entry, `__joined_<table>.` once a join has run
  const prefixes = new Map<string, string>([[plan.entryTable, ""]]);
  const pathOf = (ref: AtscriptQueryFieldRef): string => {
    const { table, source } = view.resolveRefSource(ref);
    const prefix = prefixes.get(table);
    if (prefix === undefined) {
      throw new Error(`View "${view.tableName}": "${table}" is not joined before it is referenced`);
    }
    return prefix + source.column;
  };

  for (const join of plan.joins) {
    pipeline.push(buildLookup(view, join, prefixes, literalOf, isTime));
    pipeline.push({
      $unwind: {
        path: `$${joinedAs(join.scope)}`,
        preserveNullAndEmptyArrays: join.kind === "left",
      },
    });
    prefixes.set(join.scope, `${joinedAs(join.scope)}.`);
  }

  // $match for view filter (query-operator semantics: `!=` also matches null / missing)
  if (plan.filter) {
    pipeline.push({
      $match: viewMatch(plan.filter, pathOf, literalOf, {
        isTime,
        ignoresCase: (ref) => refIgnoresCase(view, ref),
      }),
    });
  }

  /** A column's source field as an aggregation operand. */
  const colSourceField = (col: TViewColumnMapping) =>
    `$${prefixes.get(col.sourceTable) ?? ""}${col.sourceColumn}`;
  // A source that may be missing (a left join, an optional field, a JSON
  // leaf) projects as null — like SQL, where every view column exists; as a
  // `$group` key it merges missing with null into ONE group.
  const colValue = (col: TViewColumnMapping): unknown => {
    const source = colSourceField(col);
    const value = col.pick ? pickExpr(source, col.pick) : source;
    return col.nullable ? orNull(value) : value;
  };
  // A `number` view column over a decimal / long source (`exact`) projects a double
  const numberPaths = new Set<string>();
  for (const fd of view.fieldDescriptors) if (fd.designType === "number") numberPaths.add(fd.path);
  const projected = (col: TViewColumnMapping, value: unknown): unknown =>
    col.exact && numberPaths.has(col.viewPath) ? asDoubleOrNull(value) : value;
  // A computed column's expression, `leaf` rendering a non-computed operand
  // column (cast to double, like SQL's CAST per leaf); computed operands are
  // inlined, each rendered once (one `leaf` mode per pipeline: grouped or flat)
  const byPath = new Map(columns.map((c) => [c.viewPath, c]));
  const rendered = new Map<string, unknown>();
  const computedExpr = (col: TViewColumnMapping, leaf: (c: TViewColumnMapping) => unknown) => {
    let out = rendered.get(col.viewPath);
    if (out === undefined) {
      out = exprToMongo(
        col.expr!,
        (path) => {
          const c = byPath.get(path)!;
          return c.expr === undefined ? { $toDouble: leaf(c) } : computedExpr(c, leaf);
        },
        col.viewPath,
      );
      rendered.set(col.viewPath, out);
    }
    return out;
  };

  if (columns.some((c) => c.aggFn)) {
    // $group stage — dimension columns into _id, aggregates as accumulators
    const group: Record<string, unknown> = { _id: {} };
    const project: Record<string, unknown> = { _id: 0 };

    // Before HAVING and the computed columns: countDistinct sets → their
    // sizes, an unconditional sum over no value → null
    const settled: Record<string, unknown> = {};
    const computed: Record<string, unknown> = {};
    for (const col of columns) {
      if (col.expr !== undefined) {
        // After `$group`: aggregates are top-level, dimensions under `_id`
        computed[col.viewColumn] = computedExpr(col, (c) =>
          c.aggFn ? `$${c.viewColumn}` : `$_id.${c.viewColumn}`,
        );
        project[col.viewColumn] = `$${col.viewColumn}`;
      } else if (col.aggFn) {
        const predicate = col.aggFilter
          ? queryNodeToExpr(
              col.aggFilter,
              (ref) => `$${pathOf(ref)}`,
              literalOf,
              (ref) => fieldOperand(`$${pathOf(ref)}`, isTime(ref)),
            )
          : undefined;
        // `'*'` is count's only (validated where the mapping is built). A sum
        // / average of a decimal or long is a `Decimal128` (exact).
        const source = col.aggField === "*" ? "*" : colSourceField(col);
        const exactMean = (col.aggFn === "sum" || col.aggFn === "avg") && col.exact !== undefined;
        let operand: unknown = source;
        if (exactMean) operand = asDecimal(source);
        else if (ignoresCase(col)) operand = smallLetters(source);
        group[col.viewColumn] = buildAccumulator(col.aggFn, operand, predicate, col.viewColumn);
        project[col.viewColumn] = projected(col, `$${col.viewColumn}`);
        if (col.aggFn === "countDistinct") {
          settled[col.viewColumn] = distinctCountExpr(`$${col.viewColumn}`);
        } else if (col.aggFn === "sum" && !predicate) {
          settled[col.viewColumn] = nullWhenEmpty(group, col.viewColumn, operand);
        }
      } else {
        // (`_id` stays as it is: a changed one keeps a filter on another key
        // from moving before `$group`, where an index serves it)
        const loose = ignoresCase(col);
        if (loose) group[SPELLING_PREFIX + col.viewColumn] = { $min: colValue(col) };
        (group._id as Record<string, unknown>)[col.viewColumn] = loose
          ? smallLetters(colSourceField(col))
          : colValue(col);
        project[col.viewColumn] = projected(col, `$${dimensionPath(col)}`);
      }
    }

    pipeline.push({ $group: group });
    // BEFORE the HAVING `$match` (which would otherwise compare a set, or a
    // sum of no value as 0)
    if (Object.keys(settled).length > 0) {
      pipeline.push({ $addFields: settled });
    }
    // Computed columns over the group's values (sizes included), BEFORE HAVING
    if (Object.keys(computed).length > 0) {
      pipeline.push({ $addFields: computed });
    }

    // HAVING → $match (post-group filter): aggregates are top-level, dimensions under _id
    if (plan.having) {
      pipeline.push({ $match: havingMatch(plan.having, byPath) });
    }

    pipeline.push({ $project: project });
  } else {
    const project: Record<string, unknown> = { _id: 0 };
    for (const col of columns) {
      project[col.viewColumn] =
        col.expr === undefined ? projected(col, colValue(col)) : computedExpr(col, colValue);
    }
    pipeline.push({ $project: project });
  }

  return pipeline;
}

/** A literal compared with the time of a time series, as the date it is stored as. */
function seriesTimeLiteral(value: unknown, path: string): unknown {
  if (Array.isArray(value)) return value.map((item) => seriesTimeLiteral(item, path));
  return value === null || value === undefined ? value : seriesTimeDate(value, path);
}

/** A field compared with another one: the time of a time series as a number, like any other time. */
function fieldOperand(path: string, isTime: boolean): unknown {
  return isTime ? { $toLong: path } : path;
}

/**
 * The declared part of the object at `path`: the fields of `pick`, at every
 * level. Any other stored value (null, missing) as it is.
 */
function pickExpr(path: string, pick: TViewPick): Document {
  const fields = Object.fromEntries(
    Object.entries(pick).map(([key, inner]) => {
      const child = `${path}.${key}`;
      return [key, inner === true ? child : pickExpr(child, inner)];
    }),
  );
  return { $cond: [{ $eq: [{ $type: path }, "object"] }, fields, path] };
}

/**
 * One join's `$lookup`.
 *
 * The simple `localField` / `foreignField` form is used whenever it is exact:
 * a single `=` between a field of the joined table and a field of an outer
 * table (the entry or an earlier join), with the joined field REQUIRED — the
 * simple form matches a null / missing local value to null / missing foreign
 * values, which a required foreign field can never hold — and both sides
 * stored alike (a time series' time is a date, any other time a number). It is kept (rather
 * than always using the pipeline form) because it can use an index on the
 * foreign field on every MongoDB version; the pipeline form's `$expr` match
 * can't before MongoDB 5.0. Everything else uses the pipeline form (`let` +
 * `$match: { $expr }`, SQL null semantics).
 */
function buildLookup(
  view: AtscriptDbView,
  join: TViewJoin,
  outer: ReadonlyMap<string, string>,
  literalOf: (ref: AtscriptQueryFieldRef, value: unknown, op: string) => unknown,
  isTime: (ref: AtscriptQueryFieldRef) => boolean,
): Document {
  const scope = join.scope;
  const as = joinedAs(scope);

  // A first-row join always takes the pipeline form (it sorts and limits)
  const simple = join.first ? undefined : simpleJoinFields(view, join, outer);
  if (simple) {
    return { $lookup: { from: join.targetTable, ...simple, as } };
  }

  const letVars: Record<string, string> = {};
  const varByPath = new Map<string, string>();
  const pathOf = (ref: AtscriptQueryFieldRef): string => {
    const { table, source } = view.resolveRefSource(ref);
    if (table === scope) {
      return `$${source.column}`;
    }
    const prefix = outer.get(table);
    if (prefix === undefined) {
      throw new Error(
        `View "${view.tableName}": the join on "${scope}" references "${table}", which is not joined before it`,
      );
    }
    const outerPath = prefix + source.column;
    let varName = varByPath.get(outerPath);
    if (!varName) {
      varName = `v${varByPath.size}`;
      varByPath.set(outerPath, varName);
      letVars[varName] = `$${outerPath}`;
    }
    return `$$${varName}`;
  };

  const expr = queryNodeToExpr(join.condition, pathOf, literalOf, (ref) =>
    fieldOperand(pathOf(ref), isTime(ref)),
  );
  const pipeline: Document[] = [{ $match: { $expr: expr } }];
  if (join.first) {
    // The first matching row by the ordering (primary key last); BSON order
    // puts null / missing first — NULL is the smallest value, as in SQL views
    const sort: Record<string, 1 | -1> = {};
    for (const { ref, desc } of join.first.order) {
      sort[view.resolveRefSource(ref).source.column] = desc ? -1 : 1;
    }
    pipeline.push({ $sort: sort }, { $limit: 1 });
  }
  return {
    $lookup: {
      from: join.targetTable,
      ...(varByPath.size > 0 ? { let: letVars } : {}),
      pipeline,
      as,
    },
  };
}

/** `{ localField, foreignField }` when the simple `$lookup` form is exact, else `undefined`. */
function simpleJoinFields(
  view: AtscriptDbView,
  join: TViewJoin,
  outer: ReadonlyMap<string, string>,
): { localField: string; foreignField: string } | undefined {
  let node = join.condition;
  if ("$and" in node) {
    const children = (node as { $and: AtscriptQueryNode[] }).$and;
    if (children.length !== 1) return undefined;
    node = children[0];
  }
  if ("$or" in node || "$not" in node || "$and" in node) return undefined;
  const comp = node as { left: AtscriptQueryFieldRef; op: string; right?: unknown };
  if (comp.op !== "$eq" || !isFieldRef(comp.right)) return undefined;

  const scope = join.scope;
  const left = view.resolveRefSource(comp.left);
  const right = view.resolveRefSource(comp.right);
  let target: typeof left;
  let local: typeof left;
  if (left.table === scope && right.table !== scope) {
    target = left;
    local = right;
  } else if (right.table === scope && left.table !== scope) {
    target = right;
    local = left;
  } else {
    return undefined;
  }
  const localPrefix = outer.get(local.table);
  if (localPrefix === undefined) return undefined;

  const foreign = target.source;
  const foreignRequired =
    !foreign.optional && foreign.designType !== "union" && foreign.designType !== "unknown";
  if (!foreignRequired || foreign.timeSeriesTime !== local.source.timeSeriesTime) return undefined;

  return { localField: localPrefix + local.source.column, foreignField: foreign.column };
}

/**
 * A view predicate (`@db.view.filter`, `@db.view.having`) as a `$match`
 * over pipeline paths: the shared query translation (`translateQueryTree` →
 * `buildMongoFilter`), so operators mean what they mean in queries (`exists`
 * = holds a value, `matches` takes `/re/flags`); a field-to-field comparison
 * becomes `$expr`. `literalOf` gives a literal compared with a `Decimal128` /
 * `Long` its `Decimal128` form; `isTime` tells the refs holding the time of a
 * time series, `ignoresCase` those that compare without letter case, except by
 * a range.
 */
function viewMatch(
  node: AtscriptQueryNode,
  pathOf: (ref: AtscriptQueryFieldRef) => string,
  literalOf: (ref: AtscriptQueryFieldRef, value: unknown) => unknown,
  {
    isTime,
    ignoresCase,
  }: Record<"isTime" | "ignoresCase", (ref: AtscriptQueryFieldRef) => boolean>,
) {
  const times = new Set<string>();
  const caseless = new Set<string>();
  const filter = translateQueryTree(
    node,
    (ref) => {
      const path = pathOf(ref);
      if (isTime(ref)) times.add(path);
      if (ignoresCase(ref)) caseless.add(path);
      return path;
    },
    literalOf,
  );
  return buildMongoFilter(filter, {
    fieldOperands: (path) => fieldOperand(`$${path}`, times.has(path)),
    ...(caseless.size > 0 && {
      collation: (path: string) => (caseless.has(path) ? "nocase" : undefined),
    }),
  });
}

/**
 * `@db.view.having` as a `$match` after `$group`: refs name view fields —
 * aggregates are top-level, dimensions under `_id`. A literal compared with
 * a column over a decimal or long source (a `Decimal128` / `Long` there) is
 * a `Decimal128` (as a double, `high >= 19.99` would compare the double just
 * below 19.99).
 */
function havingMatch(
  node: AtscriptQueryNode,
  colMap: ReadonlyMap<string, TViewColumnMapping>,
): Document {
  const colOf = (ref: AtscriptQueryFieldRef) => (ref.type ? undefined : colMap.get(ref.field));
  return viewMatch(
    node,
    (ref) => {
      const col = colOf(ref);
      if (!col) return ref.field;
      // Aggregates and computed columns are top-level after `$group`
      return col.aggFn || col.expr !== undefined ? col.viewColumn : dimensionPath(col);
    },
    (ref, value) => {
      const col = colOf(ref);
      if (col?.timeSeriesTime) return seriesTimeLiteral(value, ref.field);
      return col?.exact ? exactLiteral(value, ref.field) : value;
    },
    {
      isTime: (ref) => colOf(ref)?.timeSeriesTime === true,
      ignoresCase: (ref) => {
        const col = colOf(ref);
        return col !== undefined && comparesIgnoringCase(col);
      },
    },
  );
}
