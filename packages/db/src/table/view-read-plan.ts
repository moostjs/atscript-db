import type {
  AtscriptQueryFieldRef,
  AtscriptQueryNode,
  TAtscriptAnnotatedType,
} from "@atscript/typescript/utils";

import {
  isFieldRef,
  walkQueryRefs,
  walkViewExpr,
  type TViewJoin,
  type TViewPlan,
} from "../query/query-tree";
import { isViewType } from "../rel/relation-helpers";
import type { TViewSource } from "./view-source";
import type { TViewColumnMapping } from "./db-view";

/**
 * One read variant of a managed view with the left joins its query does not
 * need removed — see `AtscriptDbView.readPlan`.
 * @since 0.1.153
 */
export interface TViewReadPlan {
  /** The view plan without the dropped joins (entry table and view filter unchanged). */
  readonly plan: TViewPlan;
  /** The column mappings that remain readable — every mapping none of whose sources was dropped. */
  readonly columns: TViewColumnMapping[];
  /** Scopes of the dropped joins, in declaration order. */
  readonly dropped: readonly string[];
  /** Physical view columns the variant no longer exposes. */
  readonly droppedColumns: readonly string[];
  /** Identifies the variant within its view (the dropped scopes) — a cache key. */
  readonly key: string;
}

/** What the planner needs from the view (kept narrow for unit tests). */
export interface TViewPrunerHost {
  readonly viewPlan: TViewPlan;
  getViewColumnMappings(): TViewColumnMapping[];
  resolveRefSource(ref: AtscriptQueryFieldRef): { table: string; source: TViewSource };
  /** Whether the adapter stores nested documents (MongoDB) rather than flat columns. */
  readonly nested: boolean;
  /**
   * The unique column sets (physical, the primary key included) of a joined
   * BASE table — of a grouped managed view, its GROUP BY columns — or
   * `undefined` when the target is another view or cannot be resolved.
   */
  uniqueKeySets(targetType: TAtscriptAnnotatedType): readonly (readonly string[])[] | undefined;
  /**
   * How a field ref's source column compares: `compare` identifies its
   * comparison semantics (collation and engine-type overrides, the table's
   * charset / collation) — two columns compare alike when equal; `encrypted`
   * when it stores ciphertext.
   */
  fieldTraits(ref: AtscriptQueryFieldRef): { compare: string; encrypted: boolean };
}

/**
 * What {@link rowPreservingProblems} reads beyond the pruner's host.
 * @since 0.1.205
 */
export interface TRowPreservingHost extends TViewPrunerHost {
  /** The view's primary-key fields. */
  primaryKeys(): readonly string[];
  /** The entry table's primary-key fields, `undefined` when it cannot be resolved. */
  entryPrimaryKeys(): readonly string[] | undefined;
}

/** Design types whose `=` compares one scalar to one scalar on every engine. */
const SCALAR_TYPES = new Set(["string", "number", "boolean", "decimal", "long", "bigint"]);

/** The comparisons of a pure conjunction (nested `$and`s flattened), or `undefined` for any `$or` / `$not`. */
function conjuncts(
  node: AtscriptQueryNode,
  out: AtscriptQueryNode[] = [],
): AtscriptQueryNode[] | undefined {
  if ("$and" in node) {
    for (const child of (node as { $and: AtscriptQueryNode[] }).$and) {
      if (!conjuncts(child, out)) return undefined;
    }
    return out;
  }
  if ("$or" in node || "$not" in node) return undefined;
  out.push(node);
  return out;
}

/** Every scope a predicate references (its field refs' tables). */
function predicateScopes(
  host: TViewPrunerHost,
  node: AtscriptQueryNode,
  out: Set<string>,
): Set<string> {
  walkQueryRefs(node, (ref) => out.add(host.resolveRefSource(ref).table));
  return out;
}

/** Whether a literal `value` compares as the scalar design type `designType` (no implicit casts). */
function literalMatches(value: unknown, designType: string): boolean {
  switch (typeof value) {
    case "string":
      return designType === "string";
    case "number":
      return designType === "number" || designType === "decimal" || designType === "long";
    case "boolean":
      return designType === "boolean";
    default:
      return false;
  }
}

/**
 * Whether the left join `join` matches AT MOST ONE target row per input row,
 * so dropping it (when nothing reads it) leaves every result row in place:
 *
 * - a first-row join (its ON pins the target's primary key to one value);
 * - otherwise its condition is a conjunction whose `=` comparisons pin EVERY
 *   column of one of the target's unique keys (primary key included) to a
 *   value that does not depend on the target — another scope's field of the
 *   same scalar design type that compares alike (collation, type overrides,
 *   table charset), or a literal of that type.
 *   Other conjuncts only narrow the match.
 *
 * Never for an inner join (it filters), a target that is a view without a
 * known key — a grouped managed view's key is its GROUP BY columns (since
 * 0.1.205), any other view's uniqueness is unknown — or a predicate with
 * `$or` / `$not`. On a document store every pinned key field must also be
 * required: a unique index over an optional field is partial there, and a
 * missing value would match many.
 */
function atMostOneMatch(host: TViewPrunerHost, join: TViewJoin): boolean {
  if (join.kind !== "left") return false;
  const keySets = host.uniqueKeySets(join.targetType());
  if (!keySets) return false;
  if (join.first) return true;
  const comparisons = conjuncts(join.condition);
  if (!comparisons) return false;
  const pinned = new Set<string>();
  for (const node of comparisons) {
    const comp = node as { left: AtscriptQueryFieldRef; op: string; right?: unknown };
    if (comp.op !== "$eq" || comp.right === null || comp.right === undefined) continue;
    const left = host.resolveRefSource(comp.left);
    const rightRef = isFieldRef(comp.right) ? comp.right : undefined;
    const right = rightRef ? host.resolveRefSource(rightRef) : undefined;
    let target: { ref: AtscriptQueryFieldRef; source: TViewSource };
    let other: { ref: AtscriptQueryFieldRef; source: TViewSource } | undefined;
    if (left.table === join.scope && right?.table !== join.scope) {
      target = { ref: comp.left, source: left.source };
      other = right && rightRef ? { ref: rightRef, source: right.source } : undefined;
    } else if (right && rightRef && right.table === join.scope && left.table !== join.scope) {
      target = { ref: rightRef, source: right.source };
      other = { ref: comp.left, source: left.source };
    } else {
      continue;
    }
    const { source } = target;
    if (source.jsonPath || source.flattened || !SCALAR_TYPES.has(source.designType)) continue;
    if (host.nested && source.optional) continue;
    const traits = host.fieldTraits(target.ref);
    if (traits.encrypted) continue;
    if (other) {
      const o = other.source;
      if (o.jsonPath || o.flattened || o.designType !== source.designType) continue;
      const otherTraits = host.fieldTraits(other.ref);
      if (otherTraits.encrypted || otherTraits.compare !== traits.compare) continue;
    } else if (!literalMatches(comp.right, source.designType)) {
      continue;
    }
    pinned.add(source.column);
  }
  return keySets.some((set) => set.length > 0 && set.every((column) => pinned.has(column)));
}

/**
 * Why a managed view's rows are NOT 1:1 with its entry table's rows — empty
 * when they are, so writes by primary key through the table reach exactly
 * the rows the view shows (the rule of `@db.view.writable`):
 *
 * - R1 not `@db.view.materialized` (its rows lag behind writes);
 * - R2 the entry is a table, not a view;
 * - R3 no `@db.agg.*` / `@db.view.having` (groups are not rows);
 * - R4 no `@db.view.filter` (a written row could vanish from reads);
 * - R5 every join is left and matches at most one row ({@link atMostOneMatch});
 * - R6 the entry has a primary key, and the view's is the entry's, under the
 *   same names, each reading the entry's own column.
 *
 * Computed columns, JSON leaves and first-row joins are fine. An external
 * view is the caller's to refuse (it has no plan).
 * @since 0.1.205
 */
export function rowPreservingProblems(host: TRowPreservingHost): string[] {
  const plan = host.viewPlan;
  const problems: string[] = [];
  if (plan.materialized) {
    problems.push("it is @db.view.materialized — its rows lag behind the writes");
  }
  const entryIsTable = !isViewType(plan.entryType());
  if (!entryIsTable) {
    problems.push(`its entry "${plan.entryTable}" is a view, not a table`);
  }
  const columns = host.getViewColumnMappings();
  const agg = columns.find((c) => c.aggFn);
  if (agg) {
    problems.push(
      `"${agg.viewPath}" is an aggregate (@db.agg.${agg.aggFn}) — groups are not table rows`,
    );
  } else if (plan.having) {
    problems.push("it has a @db.view.having — groups are not table rows");
  }
  if (plan.filter) {
    problems.push(
      "it has a @db.view.filter — rows written through the table could vanish from its reads",
    );
  }
  for (const join of plan.joins) {
    if (join.kind !== "left") {
      problems.push(`the join on "${join.scope}" is inner — it drops table rows without a match`);
    } else if (!atMostOneMatch(host, join)) {
      problems.push(
        `the join on "${join.scope}" may match several rows — join on every column of a primary / unique key of a table, or make it a first-row join`,
      );
    }
  }
  if (entryIsTable) problems.push(...primaryKeyProblems(host, columns));
  return problems;
}

/** R6 of {@link rowPreservingProblems}: the view's primary key is its entry table's. */
function primaryKeyProblems(host: TRowPreservingHost, columns: TViewColumnMapping[]): string[] {
  const plan = host.viewPlan;
  const entryKeys = host.entryPrimaryKeys();
  if (!entryKeys) return [`its entry "${plan.entryTable}" is not a table of its DbSpace`];
  if (entryKeys.length === 0) {
    return [
      `its table "${plan.entryTable}" has no primary key — a write could not address one row`,
    ];
  }
  const keys = host.primaryKeys();
  if (keys.length !== entryKeys.length || keys.some((k, i) => k !== entryKeys[i])) {
    return [
      `its primary key [${keys.join(", ")}] is not its table's [${entryKeys.join(", ")}] — extend the table (\`extends\`) so its key is the view's`,
    ];
  }
  for (const key of entryKeys) {
    const column = columns.find((c) => c.viewPath === key);
    const own = host.resolveRefSource({ field: key } as AtscriptQueryFieldRef).source.column;
    if (
      !column ||
      column.sourceTable !== plan.entryTable ||
      column.sourceColumn !== own ||
      column.expr !== undefined ||
      column.json !== undefined ||
      column.aggFn !== undefined
    ) {
      return [`its key "${key}" does not read the column "${key}" of "${plan.entryTable}"`];
    }
  }
  return [];
}

/** The precomputed, query-independent part of a view's pruning. */
interface TPrunerState {
  /** Scopes every read keeps: the entry, the view filter's, every non-droppable join's. */
  base: Set<string>;
  joins: Array<{ join: TViewJoin; droppable: boolean; refs: Set<string> }>;
  /** Scopes each mapping reads (a computed column: its operands', transitively). */
  columnScopes: Map<TViewColumnMapping, Set<string>>;
  byColumn: Map<string, TViewColumnMapping>;
  columns: TViewColumnMapping[];
}

function prunerState(host: TViewPrunerHost): TPrunerState | undefined {
  const plan = host.viewPlan;
  if (plan.materialized || !plan.joins.some((j) => j.kind === "left")) return undefined;
  const columns = host.getViewColumnMappings();
  // Grouped views (v1): every row feeds a group, keep the definition as is
  if (columns.some((c) => c.aggFn)) return undefined;

  const joins = plan.joins.map((join) => {
    const refs = predicateScopes(host, join.condition, new Set());
    for (const { ref } of join.first?.order ?? []) refs.add(host.resolveRefSource(ref).table);
    refs.delete(join.scope);
    return { join, droppable: atMostOneMatch(host, join), refs };
  });
  if (!joins.some((j) => j.droppable)) return undefined;

  const base = new Set<string>([plan.entryTable]);
  if (plan.filter) predicateScopes(host, plan.filter, base);
  for (const j of joins) {
    if (!j.droppable) base.add(j.join.scope);
  }

  const byPath = new Map(columns.map((c) => [c.viewPath, c]));
  const columnScopes = new Map<TViewColumnMapping, Set<string>>();
  const scopesOf = (c: TViewColumnMapping): Set<string> => {
    let scopes = columnScopes.get(c);
    if (scopes) return scopes;
    scopes = new Set<string>();
    columnScopes.set(c, scopes);
    if (c.expr === undefined) {
      scopes.add(c.sourceTable);
    } else {
      const out = scopes;
      walkViewExpr(c.expr, (path) => {
        const leaf = byPath.get(path);
        // The mapping builder rejects an unknown operand; keep everything if one slipped through
        if (!leaf) {
          for (const j of joins) out.add(j.join.scope);
          return;
        }
        for (const scope of scopesOf(leaf)) out.add(scope);
      });
    }
    return scopes;
  };
  for (const c of columns) scopesOf(c);

  return {
    base,
    joins,
    columnScopes,
    byColumn: new Map(columns.map((c) => [c.viewColumn, c])),
    columns,
  };
}

/**
 * The read planner of one managed view: memoised per dropped-join set.
 * @since 0.1.153
 */
export class ViewReadPlanner {
  private _state?: TPrunerState | null;
  private readonly _variants = new Map<string, TViewReadPlan>();

  constructor(private readonly _host: TViewPrunerHost) {}

  /** Whether any join of the view can ever be dropped. */
  get prunable(): boolean {
    return this._getState() !== undefined;
  }

  private _getState(): TPrunerState | undefined {
    if (this._state === undefined) {
      try {
        this._state = prunerState(this._host) ?? null;
      } catch {
        // A view whose refs do not resolve fails where it is created / read —
        // never prune it.
        this._state = null;
      }
    }
    return this._state ?? undefined;
  }

  /** The mappings a needed (physical) name reads: exact, or a document path above / below it. */
  private _matching(state: TPrunerState, name: string): TViewColumnMapping[] {
    const exact = state.byColumn.get(name);
    if (exact) return [exact];
    return state.columns.filter(
      (c) => name.startsWith(`${c.viewColumn}.`) || c.viewColumn.startsWith(`${name}.`),
    );
  }

  plan(needed: Iterable<string> | undefined): TViewReadPlan | undefined {
    const state = this._getState();
    if (!state) return undefined;
    const keep = new Set(state.base);
    const read =
      needed === undefined ? state.columns : [...needed].flatMap((n) => this._matching(state, n));
    for (const c of read) {
      for (const scope of state.columnScopes.get(c)!) keep.add(scope);
    }
    // Reverse pass: a join's ON references only the entry and EARLIER joins,
    // so one pass from the last join reaches the fixpoint.
    const dropped: string[] = [];
    for (let i = state.joins.length - 1; i >= 0; i--) {
      const { join, droppable, refs } = state.joins[i];
      if (droppable && !keep.has(join.scope)) {
        dropped.push(join.scope);
      } else {
        for (const scope of refs) keep.add(scope);
      }
    }
    if (dropped.length === 0) return undefined;
    dropped.reverse();
    const key = dropped.join("\u0000");
    let variant = this._variants.get(key);
    if (!variant) {
      const gone = new Set(dropped);
      const plan = this._host.viewPlan;
      const columns: TViewColumnMapping[] = [];
      const droppedColumns: string[] = [];
      for (const c of state.columns) {
        const reads = state.columnScopes.get(c)!;
        if ([...reads].some((scope) => gone.has(scope))) droppedColumns.push(c.viewColumn);
        else columns.push(c);
      }
      variant = {
        plan: { ...plan, joins: plan.joins.filter((j) => !gone.has(j.scope)) },
        columns,
        dropped,
        droppedColumns,
        key,
      };
      this._variants.set(key, variant);
    }
    return variant;
  }
}
