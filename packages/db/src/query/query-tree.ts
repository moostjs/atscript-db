import type {
  TAtscriptAnnotatedType,
  AtscriptExprNode,
  AtscriptQueryNode,
  AtscriptQueryFieldRef,
} from "@atscript/typescript/utils";
import type { FilterExpr } from "@uniqu/core";

import { DbError } from "../db-error";

export type {
  AtscriptQueryNode,
  AtscriptQueryFieldRef,
  AtscriptQueryComparison,
  AtscriptRef,
  AtscriptExprNode,
  AtscriptOrderItem,
} from "@atscript/typescript/utils";

/**
 * `true` when a query-tree operand is a field reference (`{ field, type? }`)
 * rather than a literal — e.g. the right side of a field-to-field comparison.
 * @since 0.1.136
 */
export function isFieldRef(value: unknown): value is AtscriptQueryFieldRef {
  return value !== null && typeof value === "object" && "field" in value;
}

/** A single join in a view query plan. */
export interface TViewJoin {
  targetType: () => TAtscriptAnnotatedType;
  /** Physical table (or view) joined. */
  targetTable: string;
  /**
   * `@db.schema` of {@link targetTable} — schema-qualifying dialects render
   * `"schema"."table" AS <scope>`.
   * @since 0.1.205
   */
  targetSchema?: string;
  /**
   * The name the join is addressed by in conditions, filters and column
   * mappings: {@link targetTable} for a plain target, the alias's type name
   * for a `@db.alias` target (`JOIN "employees" AS "Manager"`).
   * @since 0.1.141
   */
  scope: string;
  condition: AtscriptQueryNode;
  /**
   * `inner` (default) drops entry rows without a match; `left` keeps them
   * with the target's columns as NULL. Joins apply in declaration order.
   * @since 0.1.136
   */
  kind: "inner" | "left";
  /**
   * Set for a first-row join (the `@db.view.joins` 4th argument): of the
   * target rows matching {@link condition} only the first by `order` joins.
   * `order` refs are qualified with the target (`ref.type`), the target's
   * primary key appended as the final ascending key unless already a key;
   * `key` is that primary key's logical path — the anchor of the join's
   * correlated subquery. NULL is the smallest value (first in `asc`).
   * @since 0.1.147
   */
  first?: {
    order: Array<{ ref: AtscriptQueryFieldRef; desc: boolean }>;
    key: string;
  };
}

/** Resolved view query plan produced by AtscriptDbView. */
export interface TViewPlan {
  entryType: () => TAtscriptAnnotatedType;
  entryTable: string;
  /**
   * `@db.schema` of {@link entryTable} — schema-qualifying dialects render
   * `"schema"."table" AS "table"`.
   * @since 0.1.205
   */
  entrySchema?: string;
  joins: TViewJoin[];
  filter?: AtscriptQueryNode;
  having?: AtscriptQueryNode;
  materialized: boolean;
}

/**
 * Translates a JS-emitted query tree into a FilterExpr.
 * Resolves field references (type + field path) to physical column names
 * via the provided resolver function. `literalOf` (since 0.1.209) gives a
 * literal compared with `ref` — not a `matches` pattern — the form the
 * engine compares it in (an exact-kind literal as the engine's decimal).
 */
export function translateQueryTree(
  node: AtscriptQueryNode,
  resolveField: (ref: AtscriptQueryFieldRef) => string,
  literalOf?: (ref: AtscriptQueryFieldRef, value: unknown) => unknown,
): FilterExpr {
  if ("$and" in node) {
    return {
      $and: (node as { $and: AtscriptQueryNode[] }).$and.map((n) =>
        translateQueryTree(n, resolveField, literalOf),
      ),
    } as FilterExpr;
  }
  if ("$or" in node) {
    return {
      $or: (node as { $or: AtscriptQueryNode[] }).$or.map((n) =>
        translateQueryTree(n, resolveField, literalOf),
      ),
    } as FilterExpr;
  }
  if ("$not" in node) {
    return {
      $not: translateQueryTree((node as { $not: AtscriptQueryNode }).$not, resolveField, literalOf),
    } as FilterExpr;
  }

  // Comparison node
  const comp = node as { left: AtscriptQueryFieldRef; op: string; right?: unknown };
  const leftField = resolveField(comp.left);

  // Field-to-field comparison
  if (isFieldRef(comp.right)) {
    const rightField = resolveField(comp.right);
    return { [leftField]: { [comp.op]: { $field: rightField } } } as FilterExpr;
  }

  // Value comparison (scalar, array, or unary like $exists — `not exists`
  // compiles to `right: false`)
  if (comp.op === "$exists") {
    return { [leftField]: { $exists: comp.right !== false } } as FilterExpr;
  }

  const value = literalOf && comp.op !== "$regex" ? literalOf(comp.left, comp.right) : comp.right;
  return { [leftField]: { [comp.op]: value } } as FilterExpr;
}

/**
 * Calls `leaf` with the field path of every field-reference leaf of a
 * computed-column expression (`@db.compute`), in source order — leaves name
 * the view's own fields.
 * @since 0.1.147
 */
export function walkViewExpr(expr: AtscriptExprNode, leaf: (path: string) => void): void {
  if (typeof expr === "number") return;
  if ("field" in expr) {
    leaf(expr.field);
    return;
  }
  for (const arg of expr.args) {
    walkViewExpr(arg, leaf);
  }
}

/** Calls `visit` with every field ref of a query-tree predicate (both sides of a field-to-field comparison), in source order. */
export function walkQueryRefs(
  node: AtscriptQueryNode,
  visit: (ref: AtscriptQueryFieldRef) => void,
): void {
  if ("$and" in node) {
    for (const child of node.$and) walkQueryRefs(child, visit);
  } else if ("$or" in node) {
    for (const child of node.$or) walkQueryRefs(child, visit);
  } else if ("$not" in node) {
    walkQueryRefs(node.$not, visit);
  } else {
    visit(node.left);
    if (isFieldRef(node.right)) visit(node.right);
  }
}

/**
 * Throws `INVALID_QUERY` unless an operation node of a computed expression
 * has the arguments its operator takes: `+ - * /` two, `neg` one, `coalesce`
 * at least two. The renderers and the query translation call it, so a
 * hand-built node with a third argument fails instead of losing it (the
 * operators are binary: nest a longer sum as `(a + b) + c`). `path` is the
 * control (or view column) the entry reports — `$select` by default. Checks
 * one node; {@link assertExprTreeArity} checks a whole tree.
 * @since 0.1.175
 */
export function assertExprArity(
  node: { op: string; args: readonly unknown[] },
  path = "$select",
): void {
  const n = node.args.length;
  let expected: string | undefined;
  if (node.op === "neg") expected = n === 1 ? undefined : "1 argument";
  else if (node.op === "coalesce") expected = n >= 2 ? undefined : "at least 2 arguments";
  else expected = n === 2 ? undefined : "2 arguments";
  if (expected === undefined) return;
  const nest =
    node.op === "+" || node.op === "*"
      ? ` — nest longer chains: (a ${node.op} b) ${node.op} c`
      : "";
  throw new DbError("INVALID_QUERY", [
    {
      path,
      message: `Operator "${node.op}" takes ${expected}, got ${n}${nest}`,
    },
  ]);
}

/**
 * {@link assertExprArity} over every operation node of a computed expression.
 * Run it once when the expression is translated — not per row in
 * {@link evaluateExpr}, which trusts its tree.
 * @since 0.1.175
 */
export function assertExprTreeArity(expr: AtscriptExprNode, path = "$select"): void {
  if (typeof expr === "number" || "field" in expr) return;
  assertExprArity(expr, path);
  for (const arg of expr.args) assertExprTreeArity(arg, path);
}

/**
 * Evaluates a computed expression in process (the memory adapter, a test, a
 * third-party adapter) with the semantics every adapter shares: IEEE double,
 * a leaf is `Number()`-ed, NULL / undefined propagates as `null`, `/` by zero
 * is `null`, `coalesce` returns its first non-null value. The tree must be
 * well-formed (operators with their arguments): check it once with
 * {@link assertExprTreeArity} when you build it, not per row here.
 * @since 0.1.148
 */
export function evaluateExpr(
  expr: AtscriptExprNode,
  leaf: (field: string) => unknown,
): number | null {
  if (typeof expr === "number") return expr;
  if ("field" in expr) {
    const v = leaf(expr.field);
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isNaN(n) ? null : n;
  }
  if (expr.op === "coalesce") {
    for (const arg of expr.args) {
      const v = evaluateExpr(arg, leaf);
      if (v !== null) return v;
    }
    return null;
  }
  const a = evaluateExpr(expr.args[0], leaf);
  if (a === null) return null;
  if (expr.op === "neg") return -a;
  const b = evaluateExpr(expr.args[1], leaf);
  if (b === null) return null;
  switch (expr.op) {
    case "+":
      return a + b;
    case "-":
      return a - b;
    case "*":
      return a * b;
    default:
      return b === 0 ? null : a / b;
  }
}

/**
 * Whether a computed-column expression may yield NULL: a `/` (division by
 * zero is NULL), a leaf for which `nullableLeaf` holds, or an operation over
 * a nullable operand — `coalesce` only when every argument is nullable.
 * @since 0.1.147
 */
export function viewExprNullable(
  expr: AtscriptExprNode,
  nullableLeaf: (path: string) => boolean,
): boolean {
  if (typeof expr === "number") return false;
  if ("field" in expr) return nullableLeaf(expr.field);
  if (expr.op === "/") return true;
  if (expr.op === "coalesce") return expr.args.every((a) => viewExprNullable(a, nullableLeaf));
  return expr.args.some((a) => viewExprNullable(a, nullableLeaf));
}

/**
 * The `@db.compute` expression of a view field, if any.
 * @since 0.1.147
 */
export function computeOf(
  fieldType: TAtscriptAnnotatedType | undefined,
): AtscriptExprNode | undefined {
  return fieldType?.metadata.get("db.compute");
}

/**
 * The transitive non-computed operands of the `@db.compute` field `field` of
 * `viewType`: its leaves, a computed leaf replaced by its own operands, and
 * (`via`) the computed fields passed through. `undefined` when `field` is not
 * computed. Cycles are not followed (they are rejected where the view's
 * columns are built).
 * @since 0.1.147
 */
export function computedOperands(
  viewType: TAtscriptAnnotatedType,
  field: string,
): { operands: string[]; via: string[] } | undefined {
  const props = viewType.type.kind === "object" ? viewType.type.props : undefined;
  const exprOf = (name: string) => computeOf(props?.get(name));
  const root = exprOf(field);
  if (root === undefined) return undefined;
  const out = new Set<string>();
  const via: string[] = [];
  const seen = new Set<string>([field]);
  const visit = (expr: AtscriptExprNode) =>
    walkViewExpr(expr, (path) => {
      const nested = exprOf(path);
      if (nested === undefined) {
        out.add(path);
      } else if (!seen.has(path)) {
        seen.add(path);
        via.push(path);
        visit(nested);
      }
    });
  visit(root);
  return { operands: [...out], via };
}
