import {
  ARITH_MAX_NODES,
  isAggregateExpr,
  isAggregateOfExpr,
  isBucketExpr,
  isSelectArithExpr,
  resolveAlias,
  type AggregateControls,
  type AggregateQuery,
  type ArithExpr,
  type FilterExpr,
  type ResolvedRowOrderKey,
  type ResolvedSelectExpr,
} from "@uniqu/core";
import type { AtscriptExprNode } from "@atscript/typescript/utils";

import { DbError } from "../db-error";
import { assertExprArity } from "./query-tree";
import { fieldKind, isFirstLast } from "./aggregate-fns";
import { numericTypeProblem } from "../shared/numeric-operand";
import type { TableMetadata } from "../table/table-metadata";
import type { TDbFieldMeta } from "../types";
import { isJsonValueField } from "./buckets";
import {
  aggregateColumns,
  type TExprAggregate,
  type TRowOrderKey,
  type TSelectExpr,
  type TUniquComputed,
} from "./uniqu-select";

/**
 * Output aliases of the computed `$select` entries of a grouped query —
 * aggregates, expressions and calendar buckets (`$as`, else uniqu's
 * `resolveAlias`).
 */
export function computedAliases(select: unknown): Set<string> {
  const aliases = new Set<string>();
  if (!Array.isArray(select)) return aliases;
  for (const item of select as unknown[]) {
    if (isAggregateExpr(item) || isBucketExpr(item)) aliases.add(resolveAlias(item));
    else if (isAggregateOfExpr(item) || isSelectArithExpr(item)) aliases.add(item.$as);
  }
  return aliases;
}

/** Most nodes a group-level expression may have once the aliases it names are inlined (SQL repeats them). */
const EXPANDED_MAX_NODES = 4 * ARITH_MAX_NODES;

/** Most expanded nodes ALL the expression entries of one query may have together. */
export const QUERY_EXPANDED_MAX_NODES = 1024;

/**
 * Why a field cannot be an arithmetic operand, or `undefined` when it can: it
 * must be a `number` (not a decimal — those are exact, an expression is IEEE
 * double — and not a timestamp-tagged number) with plain column storage. The
 * runtime twin of `@db.compute`'s operand rule, so declared and query-time
 * arithmetic accept the same fields.
 */
export function numericOperandProblem(fd: TDbFieldMeta): string | undefined {
  if (fd.encrypted) return "is encrypted";
  if (isJsonValueField(fd)) return "is not a scalar number";
  return numericTypeProblem({
    base: fd.designType,
    tags: (fd.type?.type as { tags?: ReadonlySet<string> } | undefined)?.tags,
  });
}

/**
 * Converts uniqu's JSON arithmetic into the `@db.compute` expression tree
 * the SQL / MongoDB / memory renderers consume: a name becomes a
 * `{ field }` leaf, unary `-` becomes `neg`. `rename` maps each name (the
 * mapper makes row-level names physical; group-level names stay aliases).
 * An operator with the wrong number of arguments (`+` with three) throws
 * `INVALID_QUERY` ({@link assertExprArity}) at `path` (`$select`). This is
 * where a query's expression is checked — once, at translation.
 */
export function arithToExprNode(
  expr: ArithExpr,
  rename: (name: string) => string = (n) => n,
  path = "$select",
): AtscriptExprNode {
  if (typeof expr === "number") return expr;
  if (typeof expr === "string") return { field: rename(expr) };
  // Unary `-` is uniqu's negation; any other arity mismatch (`+` with three
  // arguments) throws rather than dropping an argument.
  const op = expr.$op === "-" && expr.$args.length === 1 ? "neg" : expr.$op;
  assertExprArity({ op, args: expr.$args }, path);
  const args = expr.$args.map((a) => arithToExprNode(a, rename, path));
  return { op, args } as AtscriptExprNode;
}

/**
 * The names an expression reads, found iteratively and bounded: this runs on
 * a raw, not yet validated expression (a 10k-deep chain must not overflow the
 * stack — `normalizeComputedSelect` rejects it afterwards). Stops after
 * {@link EXPANDED_MAX_NODES} nodes: the shape rules reject anything larger later.
 * (`@uniqu/core`'s `arithNames` is iterative too but unbounded, so it is not used here.)
 */
function boundedArithNames(expr: unknown): string[] {
  const out = new Set<string>();
  const stack: unknown[] = [expr];
  for (let visited = 0; stack.length > 0 && visited < EXPANDED_MAX_NODES; visited++) {
    const e = stack.pop();
    if (typeof e === "string") out.add(e);
    else if (e && typeof e === "object" && Array.isArray((e as { $args?: unknown }).$args)) {
      const args = (e as { $args: unknown[] }).$args;
      for (let i = args.length - 1; i >= 0; i--) stack.push(args[i]);
    }
  }
  return [...out];
}

/**
 * The field paths a `$select` entry reads from the table's rows: a plain
 * field, an aggregate's `$field` (`*` excluded), a row-level expression's
 * names, a calendar bucket's source. A group-level expression contributes
 * none (its names are aliases).
 */
export function entryFields(item: unknown): string[] {
  if (typeof item === "string") return [item];
  // `countDistinct` may list several fields (each is a path of its own)
  if (isAggregateExpr(item)) return [...aggregateColumns(item)];
  if (isAggregateOfExpr(item)) return boundedArithNames(item.$expr);
  if (isBucketExpr(item)) return [item.$field];
  return [];
}

/** Keys of a `$rowOrder` control (the raw object), or `[]`. */
export function rowOrderKeys(rowOrder: unknown): string[] {
  return rowOrder && typeof rowOrder === "object" ? Object.keys(rowOrder) : [];
}

/**
 * Schema-dependent rules of query-time arithmetic and `first` / `last`, after
 * the shape normalizer and the path guard:
 *
 * - every row-level operand and every group-level operand that is a `$groupBy`
 *   field is a numeric field ({@link numericOperandProblem});
 * - every group-level operand that is a `$select` alias is numeric: counts and
 *   expressions always, `sum` / `avg` / `min` / `max` / `first` / `last` when
 *   their `$field` is;
 * - a `sum` / `avg` field holds numbers: a number, decimal or long, not text or
 *   a boolean. A `$count` without `$having` computes no aggregate, so it is not
 *   checked there;
 * - a `first` / `last` field is a scalar (no JSON value or array);
 * - in a strict (dimension / measure) table row-level operands are measures and
 *   `$rowOrder` keys are dimensions or measures (a `first` / `last` field
 *   follows the aggregate rule in `aggregate()`);
 * - an operand or `first` / `last` field tagged with a quantity ref needs that
 *   ref in `$groupBy`;
 * - a group-level expression stays within {@link EXPANDED_MAX_NODES} once the
 *   aliases it names are inlined (SQL repeats them at every use), and all the
 *   expression entries of the query together within {@link QUERY_EXPANDED_MAX_NODES}.
 *
 * Unknown fields are the path guard's, so they are skipped here.
 *
 * @throws DbError `INVALID_QUERY` with every issue.
 */
export function checkAggregateExprs(
  meta: TableMetadata,
  query: AggregateQuery,
  exprs: readonly ResolvedSelectExpr[],
  rowOrder: readonly ResolvedRowOrderKey[] | undefined,
): void {
  const select = query.controls.$select;
  if (!Array.isArray(select)) return;
  const issues: Array<{ path: string; message: string }> = [];
  const fdOf = (name: string) => meta.descriptorByPath.get(name);
  const numericField = (name: string): boolean => {
    const fd = fdOf(name);
    return fd === undefined || numericOperandProblem(fd) === undefined;
  };
  const operandIssue = (name: string) => {
    if (!numericField(name)) {
      issues.push({
        path: "$select",
        message: `Field "${name}" is not numeric — arithmetic needs a number field (not decimal, long, timestamp or text)`,
      });
    }
  };

  // alias → whether the entry is a number (QX2)
  const numericAlias = new Map<string, boolean>();
  for (const item of select as unknown[]) {
    if (isAggregateExpr(item)) {
      const counts = item.$fn === "count" || item.$fn === "countDistinct";
      numericAlias.set(
        resolveAlias(item),
        counts || (typeof item.$field === "string" && numericField(item.$field)),
      );
    } else if (isAggregateOfExpr(item) || isSelectArithExpr(item)) {
      numericAlias.set(item.$as, true);
    }
  }

  const strict = meta.dimensions.length > 0 || meta.measures.length > 0;
  const groupBy = new Set(query.controls.$groupBy);
  const refGroup = (label: string, field: string) => {
    const ref = meta.quantityRefByField.get(field);
    if (ref && !groupBy.has(ref)) {
      issues.push({
        path: "$select",
        message: `${label} requires "${ref}" in $groupBy — quantity-ref-tagged fields must be grouped by their dimension`,
      });
    }
  };

  for (const e of exprs) {
    if (e.level === "row") {
      for (const name of e.names) {
        operandIssue(name);
        if (strict && fdOf(name) && !meta.measures.includes(name)) {
          issues.push({
            path: "$select",
            message: `Expression operand "${name}" is not a measure`,
          });
        }
        refGroup(`Expression "${e.alias}"`, name);
      }
      continue;
    }
    for (const name of e.names) {
      const isAlias = numericAlias.has(name);
      if (isAlias) {
        if (numericAlias.get(name) === false) {
          issues.push({
            path: "$select",
            message: `"${name}" is not numeric and cannot be used in an expression`,
          });
        }
      } else operandIssue(name);
    }
  }

  const computes = !query.controls.$count || query.controls.$having !== undefined;
  for (const item of select as unknown[]) {
    if (!computes || !isAggregateExpr(item) || (item.$fn !== "sum" && item.$fn !== "avg")) continue;
    // (a field list is `countDistinct`'s only)
    const field = item.$field as string;
    const fd = fdOf(field);
    if (!fd) continue;
    const kind = fieldKind(fd);
    if (kind === undefined || kind === "boolean") {
      issues.push({
        path: "$select",
        message: `Field "${field}" is not numeric — ${item.$fn} needs a number, decimal or long field`,
      });
    }
  }

  for (const item of select as unknown[]) {
    if (!isFirstLast(item)) continue;
    // (a field list is `countDistinct`'s only)
    const field = item.$field as string;
    const fd = fdOf(field);
    if (fd && (isJsonValueField(fd) || fd.designType === "array")) {
      issues.push({
        path: "$select",
        message: `${item.$fn}("${field}") needs a scalar field — not a JSON value or array`,
      });
    }
  }
  for (const key of rowOrder ?? []) {
    if (
      strict &&
      fdOf(key.field) &&
      !meta.dimensions.includes(key.field) &&
      !meta.measures.includes(key.field)
    ) {
      issues.push({
        path: "$rowOrder",
        message: `$rowOrder field "${key.field}" is not a dimension or measure`,
      });
    }
  }

  // Expanded size: an alias used twice doubles what it stands for, so a short
  // chain (`x = a+a`, `y = x*x`, …) blows up exponentially in SQL.
  const expanded = new Map<string, number>();
  const countNodes = (expr: ArithExpr): number =>
    typeof expr === "number"
      ? 1
      : typeof expr === "string"
        ? (expanded.get(expr) ?? 1)
        : 1 + expr.$args.reduce<number>((sum, arg) => sum + countNodes(arg), 0);
  let total = 0;
  const issuesBeforeSize = issues.length;
  for (const e of exprs) {
    const size = countNodes(e.expr);
    expanded.set(e.alias, size);
    total += size;
    if (size > EXPANDED_MAX_NODES) {
      issues.push({
        path: "$select",
        message: `Expression "${e.alias}" is too large once its aliases are expanded (more than ${EXPANDED_MAX_NODES} nodes)`,
      });
    }
  }

  // (a per-entry issue already says the query is too large)
  if (total > QUERY_EXPANDED_MAX_NODES && issues.length === issuesBeforeSize) {
    issues.push({
      path: "$select",
      message: `The expressions of this query are too large together (more than ${QUERY_EXPANDED_MAX_NODES} nodes once their aliases are expanded)`,
    });
  }

  if (issues.length) throw new DbError("INVALID_QUERY", issues);
}

/**
 * How one grouped level names its operands physically (see
 * {@link computedParts}): the column of a name, its descriptor, a condition
 * translated like that level's filter, the level's computed aliases, and the
 * physical columns that identify a row (the `$rowOrder` tie-break).
 */
export interface TComputedNames {
  column(name: string): string;
  fdOf(name: string): TDbFieldMeta | undefined;
  condition(where: FilterExpr): FilterExpr;
  aliases: ReadonlySet<string>;
  tieBreak: readonly string[];
}

/**
 * The arithmetic and `$rowOrder` parts of a grouped level with PHYSICAL
 * names (`names` maps them — the table, or the inner columns of a
 * two-level aggregate): a row-level operand is a column; a group-level
 * operand stays an alias, or becomes the physical name of a `$groupBy`
 * field. `names.tieBreak` is appended to the order as the final ascending
 * tie-break.
 */
export function computedParts(
  names: TComputedNames,
  exprs: readonly ResolvedSelectExpr[],
  rowOrder: readonly ResolvedRowOrderKey[] | undefined,
  select: AggregateControls["$select"],
): TUniquComputed {
  // The columns a single-field aggregate or a calendar bucket reads, with their
  // descriptors (an adapter whose engine cannot aggregate a type directly
  // needs the type).
  const sources = new Map<string, TDbFieldMeta>();
  // The conditions of row-level expression aggregates, by alias (translated like the filter).
  const exprWheres = new Map<string, FilterExpr>();
  for (const item of select ?? []) {
    if (isAggregateOfExpr(item) && item.$where !== undefined) {
      exprWheres.set(item.$as, names.condition(item.$where as FilterExpr));
    }
    // (a field list is `countDistinct`'s only)
    if (!isAggregateExpr(item) && !isBucketExpr(item)) continue;
    if (typeof item.$field !== "string") continue;
    const fd = names.fdOf(item.$field);
    if (fd) sources.set(names.column(item.$field), fd);
  }
  const exprAggregates: TExprAggregate[] = [];
  const groupExprs: TSelectExpr[] = [];
  for (const e of exprs) {
    const operands = new Set<string>();
    const node = arithToExprNode(e.expr, (name) => {
      const resolved = e.level === "group" && names.aliases.has(name) ? name : names.column(name);
      operands.add(resolved);
      return resolved;
    });
    if (e.level === "row") {
      const where = exprWheres.get(e.alias);
      exprAggregates.push({
        fn: e.fn!,
        alias: e.alias,
        expr: node,
        names: [...operands],
        ...(where !== undefined && { where }),
      });
    } else {
      groupExprs.push({ alias: e.alias, expr: node, names: [...operands] });
    }
  }
  let order: TRowOrderKey[] | undefined;
  if (rowOrder?.length) {
    order = rowOrder.map((k) => ({
      column: names.column(k.field),
      desc: k.desc,
      ...(k.nulls && { nulls: k.nulls }),
    }));
    for (const column of names.tieBreak) {
      if (!order.some((k) => k.column === column)) order.push({ column, desc: false });
    }
  }
  return { exprAggregates, exprs: groupExprs, rowOrder: order, sources };
}
