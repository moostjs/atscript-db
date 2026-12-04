// The compile-time typing of an aggregate query (since 0.1.207): what
// `AtscriptDbReadable.aggregate()` and the db-client's `aggregate()` check a
// literal query against, and the rows they answer. Type-only.
import type {
  AggregateControls,
  AggregateResult,
  ComputedExpr,
  NestedAggregateControls,
  NestedAggregateResult,
  ValidAggSort,
  ValidControls,
  ValidGroupBy,
  ValidNested,
} from "@uniqu/core";

/** A two-level aggregate query: one with `controls.$from`. */
type NestedShape = { controls: { $from: object } };

/**
 * The controls `aggregate()` takes over the fields `T` (since 0.1.213): uniqu's flat or
 * two-level controls, and a grouped text search — `$search` (the term) and `$index` (the
 * text index it uses).
 */
export type DbAggregateControls<T> = (AggregateControls<T> | NestedAggregateControls<T>) & {
  $search?: string;
  $index?: string;
};

/**
 * The check an aggregate query `Q` over the fields `T` must pass: a two-level
 * query (`controls.$from`) by `ValidNested`; a flat one by `ValidGroupBy` (each
 * `$groupBy` entry a field or a bucket alias) and `ValidAggSort` (each `$sort`
 * key a `$groupBy` key or a `$select` field or alias); and each control a keyword
 * of {@link DbAggregateControls} (`ValidControls`, since 0.1.213: a misspelled one
 * fails beside valid ones too). Intersect it with the inferred query: a name that
 * fails maps to `never` and the call does not compile.
 */
export type AggregateCheck<T, Q> = (Q extends NestedShape
  ? ValidNested<T, Q>
  : ValidGroupBy<T, Q> & ValidAggSort<T, Q>) &
  ValidControls<DbAggregateControls<T>, Q>;

/** {@link AggregateCheck} of the controls `C` alone. */
export type AggregateControlsCheck<T, C> =
  AggregateCheck<T, { controls: C }> extends { controls: infer X } ? X : unknown;

/** The field names (plain string entries) of the literal `$select` of `Q`. */
type SelectedFields<Q> = Q extends { controls: { $select: readonly (infer E)[] } }
  ? Extract<E, string>
  : never;

/** The top-level name of a path: `"stats.views"` → `"stats"`. */
type Head<K extends string> = K extends `${infer H}.${string}` ? H : K;

/** A row with dotted keys nested: `{ "stats.views": number }` → `{ stats: { views: number } }`. */
type Unflatten<R> = {
  [K in keyof R & string as Head<K>]: K extends `${infer H}.${string}`
    ? Unflatten<{ [D in keyof R & string as D extends `${H}.${infer Rest}` ? Rest : never]: R[D] }>
    : R[K];
};

/**
 * The row `R` with its dotted field keys `F` nested, as every adapter returns
 * a grouped `"stats.views"` (`{ stats: { views } }`, since 0.1.207); aliases
 * stay flat. `R` as it is when no selected field is dotted.
 */
type NestFields<R, F extends string> = [Extract<F, `${string}.${string}`>] extends [never]
  ? R
  : Omit<R, F> & Unflatten<Pick<R, F & keyof R>> extends infer X
    ? { [K in keyof X]: X[K] }
    : never;

/**
 * The `$groupBy` of `Q`, or an empty tuple: a query without one is ungrouped (one
 * row, even over no input).
 */
type GroupByOf<Q> = Q extends { controls: { $groupBy: infer G extends readonly unknown[] } }
  ? G
  : [];

/**
 * The rows an aggregate query `Q` over the fields `T` answers: a two-level
 * query's by `NestedAggregateResult`, a flat one's by `AggregateResult` over its
 * literal `$select` and its `$groupBy` (since 0.1.214: an ungrouped query's value
 * aggregates are `| null`, its counts stay `number`); `Record<string, unknown>`
 * rows without a literal `$select`. A dotted field (`"stats.views"`) is nested in
 * the row, like on `findMany`.
 */
export type AggregateRows<T, Q> = Q extends NestedShape
  ? NestFields<NestedAggregateResult<T, Q>, SelectedFields<Q>>[]
  : Q extends { controls: { $select: infer S extends readonly (string | ComputedExpr)[] } }
    ? NestFields<AggregateResult<T, S, GroupByOf<Q>>, Extract<S[number], string>>[]
    : Record<string, unknown>[];

/**
 * The fields an aggregate over the own props `O` is typed by: `O`, or any field
 * (`Record<string, unknown>`) for an untyped table, whose own props are `{}`.
 */
export type AggregateOwn<O> = [keyof O] extends [never] ? Record<string, unknown> : O;
