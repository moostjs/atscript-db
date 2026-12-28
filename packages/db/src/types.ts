import type {
  AtscriptQueryNode,
  NavPropsOf,
  TAtscriptAnnotatedType,
  TAtscriptDataType,
  TError,
  TSerializedAnnotatedType,
} from "@atscript/typescript/utils";
import type {
  AggregateFn,
  BucketUnit,
  FilterExpr as _FilterExpr,
  UniqueryControls as _UniqueryControls,
  TypedWithRelation as _TypedWithRelation,
  Uniquery as _Uniquery,
  UniqueryInsights,
  WithRelation,
} from "@uniqu/core";
import type { TDbCas, TDbFieldOp, TDbVersion, TFieldOps } from "./ops";
import type { TArrayPatch } from "./patch/patch-types";
import type { DB_FULLTEXT_LANGUAGES, DB_FULLTEXT_MATCH_MODES } from "./shared/fulltext-options";
import type { TRelationFilterTable } from "./query/relation-filter";
import type { UniquSelect } from "./query/uniqu-select";
import type { TableMetadata } from "./table/table-metadata";

export type { FlatOf, PrimaryKeyOf, OwnPropsOf, NavPropsOf } from "@atscript/typescript/utils";

// ── Re-export uniqu types as canonical filter/query format ──────────────────

export type {
  FilterExpr,
  FieldOpsFor,
  NullsPlacement,
  UniqueryControls,
  Uniquery,
  WithRelation,
  TypedWithRelation,
  AggregateExpr,
  AggregateFn,
  AggregateControls,
  AggregateQuery,
  AggregateResult,
  DecimalText,
  // two-level aggregates
  AggregateStage,
  NestedAggregateControls,
  NestedAggregateQuery,
  NestedAggregateResult,
  StageRow,
  ValidNested,
} from "@uniqu/core";

// ── Resolved query types (adapter-facing) ──────────────────────────────────

/** Controls with resolved projection. Used in the adapter interface. */
export interface DbControls extends Omit<_UniqueryControls, "$select" | "$rowOrder" | "$with"> {
  $select?: UniquSelect;
  /**
   * The `$with` relations, resolved by the core. Set only for an adapter
   * whose `supportsWithInRead()` is true; otherwise the core loads the
   * relations itself and the adapter never sees them.
   */
  $with?: TResolvedWith[];
  /**
   * The inner level of a two-level aggregate (only on adapters
   * whose `supportsNestedAggregates()` is true): a grouped aggregate over the
   * query's filtered rows whose `$select` lists every inner column. The root
   * controls aggregate its rows — see `BaseDbAdapter.supportsNestedAggregates`.
   */
  $from?: DbControls;
  /**
   * `false` — a text search computes no relevance score: rows come in `$sort`
   * order, or primary-key order without one. `vectorSearch()`
   * and `geoSearch()` reject it — their order is the similarity / distance.
   * Default `true`.
   */
  $rank?: boolean;
  /** The resolved `$snippet` of a text search — see `BaseDbAdapter.supportsSearchSnippets`. */
  $snippet?: TResolvedSnippet;
}

/**
 * A `$snippet` as the adapter receives it: `field` is the PHYSICAL name of a
 * text member of the index searched, `size` the excerpt's length in words
 * (1–64) — see `BaseDbAdapter.supportsSearchSnippets`.
 */
export interface TResolvedSnippet {
  field: string;
  size: number;
}

/**
 * One part of a `$snippet` excerpt: a run of plain text, or a word the search
 * matched (`hit: true`). Render `text` as text (never as HTML): the parts carry
 * the stored text as is, markup included.
 */
export interface TDbSnippetPart {
  text: string;
  hit?: true;
}

/**
 * The `$snippet` a row of query `Q` carries: `{ $snippet: TDbSnippetPart[] }`
 * when `Q`'s controls name one, else nothing.
 */
export type DbSnippetRow<Q> = Q extends { controls: { $snippet: string } }
  ? { $snippet: TDbSnippetPart[] }
  : unknown;

/** Query object with resolved projection. Passed to adapter methods. */
export interface DbQuery {
  filter: _FilterExpr;
  controls: DbControls;
  /** Pre-computed query insights (field → operators). Adapters may use this to apply query-time behaviour (e.g. collation). */
  insights?: UniqueryInsights;
  /**
   * Row lock the read takes (`findOne` / `findMany` with `{ lock }`).
   * Only ever set on a table read inside a transaction of the
   * adapter's owner, and only when `supportsReadLocks()` is true. SQL
   * adapters render `FOR UPDATE` / `FOR SHARE` [`NOWAIT` / `SKIP LOCKED`];
   * an adapter whose transaction already serialises writers may ignore it.
   */
  lock?: TDbReadLock;
}

/**
 * One `$with` entry as an adapter whose `supportsWithInRead()` is true
 * receives it, in `query.controls.$with` of a row read. The adapter returns
 * every row with the related row(s) under `nav` (`null` / `[]` when there
 * are none), read with `query`.
 */
export interface TResolvedWith {
  kind: Exclude<TDbRelation["direction"], "via">;
  /** Navigation field: each row carries the related row(s) under this name. */
  nav: string;
  /** `true`: an array of related rows; `false`: one related row or `null`. */
  isArray: boolean;
  /** The related table: `{ table, name, adapter }`, as in `ResolvedRelationFilter`. */
  target: TRelationFilterTable;
  /**
   * The related table's adapter-facing query (physical names, the
   * relation's `@db.rel.filter` and the entry's filter conjoined), without
   * `$skip` / `$limit`; `controls.$with` holds the nested entries.
   */
  query: DbQuery;
}

// ── Locking reads & isolation ──────────────────────────────

/** Lock strength of a locking read: exclusive (`update`) or shared (`share`). */
export type TDbLockMode = "update" | "share";

/**
 * What a locking read does when a row is locked by another transaction:
 * `block` (default) waits for it; `nowait` fails at once with a retryable
 * `DbError("LOCK_TIMEOUT")`; `skipLocked` leaves the locked rows out of the
 * result.
 */
export type TDbLockWait = "block" | "nowait" | "skipLocked";

/** The resolved row lock handed to the adapter on {@link DbQuery.lock}. */
export interface TDbReadLock {
  mode: TDbLockMode;
  wait: TDbLockWait;
}

/**
 * Second argument of `findOne` / `findMany` (and part of the `findById` /
 * `findOneByRow` options): a locking read. Server-side only — it is never a
 * query control, so it cannot arrive over HTTP.
 *
 * A lock requires a `withTransaction` scope of the table's adapter and a
 * table (not a view); `$groupBy` / aggregate `$select` / `$count` reads are
 * rejected. Only the root rows are locked — `$with` relations load with
 * plain reads. The locks are held until the outermost transaction commits
 * or rolls back.
 */
export interface TReadLockOptions {
  /** `'update'` — exclusive row lock (`FOR UPDATE`); `'share'` — shared lock (`FOR SHARE`). */
  lock?: TDbLockMode;
  /** Behaviour on a row locked by another transaction (default `'block'`); requires `lock`. */
  wait?: TDbLockWait;
}

/**
 * One `$with` entry of a typed read: uniqu's `TypedWithRelation`, or a dotted name
 * (`"tasks.assignee"`, alone or as `name`). Of a dotted name only the relation it starts
 * with is checked here, the rest at run time: every path of a large model would be too
 * many types.
 */
export type DbWithRelation<Nav extends Record<string, unknown>> =
  | _TypedWithRelation<Nav>
  | `${keyof Nav & string}.${string}`
  | (Omit<WithRelation, "name"> & { name: `${keyof Nav & string}.${string}` });

/** uniqu's controls over the fields `T`, `$with` taking {@link DbWithRelation}. */
export type DbRowControls<T, Nav extends Record<string, unknown> = Record<string, unknown>> = {
  // (`Omit` would keep an untyped table's index signature only)
  [K in keyof _UniqueryControls<T, Nav> as K extends "$with" ? never : K]: _UniqueryControls<
    T,
    Nav
  >[K];
} & { $with?: DbWithRelation<Nav>[] };

/**
 * The controls of a typed read (the db-client's `ReadControls` build on it): uniqu's
 * controls over the fields `T` and the relations `Nav`, and the search keywords below. A
 * typed table's controls are closed: a misspelled keyword fails to compile. An untyped
 * table's pass any `$`-keyword through.
 */
export type DbReadControls<
  T,
  Nav extends Record<string, unknown> = Record<string, unknown>,
> = DbRowControls<T, Nav> & {
  /**
   * `false` — a text search computes no relevance score: rows come in `$sort` order, or
   * primary-key order without one. A vector or geo search refuses it. Default `true`.
   */
  $rank?: boolean;
  /**
   * Text search on MongoDB Atlas: the typo tolerance of this read — `1` or `2` edits, `0`
   * none — over the index's declared `fuzzy`.
   */
  $fuzzy?: number;
  /** Vector search: the lowest `$score` a row is returned with. */
  $threshold?: number;
  /** Geo search: the farthest distance (meters) a row is returned at. */
  $maxDistance?: number;
  /** Geo search: the nearest distance (meters) a row is returned at. */
  $minDistance?: number;
  /**
   * Text search: an excerpt of a text field of the index searched, around the
   * words the search matched there — `"body"`, or with its length in words,
   * `"body:32"` (1–64, default 20). Each returned row carries it as `$snippet`:
   * {@link TDbSnippetPart}s, `[]` when the field holds no match. An engine
   * without a highlighter refuses it (`NOT_SUPPORTED`), any read but a text
   * search too (`INVALID_QUERY`).
   */
  $snippet?: string;
};

/**
 * The fields `T` as a filter compares them: a list of numbers, which a `db.geoPoint`
 * is typed as, takes `$geoWithin` too (uniqu's operators do not list it).
 */
export type FilterFields<T> = {
  [K in keyof T]: number[] extends T[K]
    ? T[K] | { $geoWithin: { center: [number, number]; radius: number } }
    : T[K];
};

/**
 * A typed read query: uniqu's query with {@link DbReadControls}. Generic code reading a
 * table of any `T` passes a query built at run time as `DbReadQuery<any, any>`.
 */
export interface DbReadQuery<
  T,
  Nav extends Record<string, unknown> = Record<string, unknown>,
> extends Omit<_Uniquery<T, Nav>, "filter" | "controls"> {
  filter?: _FilterExpr<FilterFields<T>, Nav>;
  controls?: DbReadControls<T, Nav>;
}

/**
 * Transaction isolation level. Semantics are "at least this level": an
 * engine that always runs stricter (SQLite) satisfies every level.
 */
export type TDbIsolationLevel = "read committed" | "repeatable read" | "serializable";

/**
 * Options of `withTransaction(fn, opts)`. `isolation` opens
 * the outermost call's transaction at that level. A nested call joins the
 * open transaction; it may request a level only when the open transaction
 * passes the {@link join} check (otherwise `INVALID_QUERY`).
 */
export interface TTransactionOptions {
  /**
   * Isolation level of the transaction. An adapter that cannot provide it
   * throws `DbError("ISOLATION_NOT_SUPPORTED")`. Omitted: the engine default
   * (PostgreSQL READ COMMITTED, MySQL REPEATABLE READ).
   */
  isolation?: TDbIsolationLevel;
  /**
   * How a NESTED call checks the open transaction (requires `isolation`):
   * - `'atLeast'` (default): joins when the open transaction runs at `isolation`
   *   or stricter. An adapter's inherent level counts, so SQLite / memory satisfy every request.
   * - `'same'`: joins only when the open transaction's OUTERMOST call asked for exactly
   *   `isolation`. Inherent levels do not count, so the rule holds alike on every adapter.
   *
   * A mismatch throws `DbError("INVALID_QUERY")`, entry code `ISOLATION_MISMATCH`,
   * params `{ requested, open, join }` — `open` is the level the rule compared (`'atLeast'`:
   * the level the transaction runs at; `'same'`: the level its outermost call asked for),
   * `null` when there is none. The outermost call is unaffected: it opens
   * the transaction at `isolation` (SQLite still runs it serializable — the "at least"
   * contract).
   */
  join?: "atLeast" | "same";
}

// ── Search Index Metadata ───────────────────────────────────────────────────

/** Describes an available search index exposed by a database adapter. */
export interface TSearchIndexInfo {
  /**
   * Index name — the name declared in the model (`@db.index.fulltext 'name'`).
   * An index with no declared name (a MongoDB dynamic Atlas mapping) is
   * `'DEFAULT'`.
   */
  name: string;
  /**
   * Other names that resolve to the same index (`$index` / `search(…, name)`),
   * kept for compatibility: the internal key (`atscript__fulltext__<name>`) on
   * PostgreSQL and MySQL, and `'DEFAULT'` for MongoDB's default text index.
   * Deprecated — address an index by {@link name}.
   */
  aliases?: string[];
  /** Human-readable label for UI display. */
  description?: string;
  /** Index type: text search or vector similarity search. */
  type?: "text" | "vector";
  /**
   * LOGICAL field paths the index reads. Absent when the adapter cannot tell
   * (e.g. a dynamic document search mapping) — treat it as "every field"
   * (fail closed) when gating access by field visibility.
   */
  fields?: string[];
  /**
   * `true` on the index of its `type` that answers a request naming none
   * (at most one per type).
   */
  isDefault?: boolean;
}

// ── Meta Response ───────────────────────────────────────────────────────────
// Shared contract for the `GET /meta` endpoint — emitted by the moost-db
// controller and consumed by the db-client runtime validator.

/** Relation summary in a meta response. */
export interface TRelationInfo {
  name: string;
  /** See `TDbRelation.direction`. */
  direction: "to" | "from" | "via" | "store";
  isArray: boolean;
  /**
   * Present (true) when the relation is `@db.rel.filterable`: clients may
   * filter by related rows (`nav=$some(…)` / `nav=$none(…)`).
   */
  filterable?: true;
}

/** Per-field capability flags in a meta response. */
export interface TFieldMeta {
  sortable: boolean;
  filterable: boolean;
  /**
   * The operators the field accepts, when that is narrower than its
   * `filterable` verdict says. With `filterable: false`: the predicates that
   * still pass the gate — `$exists` on a relational adapter's JSON / array
   * column, `$geoWithin` on a geoPoint of a geo-searchable adapter (what
   * moost-db reports). With `filterable: true`: a server that
   * accepts only some comparison operators lists them (moost-db: the
   * adapter's `filterOps(fd)`), and a client offers only the
   * conditions whose operators are all listed. Absent: the `filterable`
   * verdict alone decides.
   */
  filterOps?: string[];
  /** Present (true) when the field is `@db.encrypted` — stored as ciphertext at rest. */
  encrypted?: boolean;
  /** Present (true) when the field carries a `@db.index.geo` geospatial index. */
  geo?: boolean;
  /**
   * Present (true) when the field is write-only over HTTP (`@db.writeOnly` or
   * stamped by a permission overlay): settable in write payloads, never
   * present in read responses. UIs render it as a set-only input.
   */
  writeOnly?: boolean;
  /**
   * Present (true) when the field is read, never written, through this
   * endpoint — the counterpart of {@link writeOnly}. The
   * server marks every field not in the model's write model: a
   * `@db.column.derived` field, a `@db.compute` or `@db.compute.host` view
   * field, and a `@db.view.writable` view's own fields (join columns,
   * computed fields) — and the owner fields (`@db.table.ownedBy`) of an
   * endpoint that serves the rows of one owner, where another value is a
   * 400; a permission overlay may mark more. A write payload
   * carrying it is accepted and the key is dropped (a field operator —
   * `$inc` / `$mul` — on a derived column is a 400). UIs render it read-only
   * and never send it. `derived` / `computed` / `hostComputed` say why.
   * A read-only endpoint marks the same fields, not every field — its
   * `crud` already says it takes no writes.
   */
  readOnly?: true;
  /**
   * Present (true) when the field is index-backed (explicit `@db.index*`,
   * primary key or unique field). Advisory only — a hint for UIs that want to
   * steer users toward cheap sort keys; it never affects whether a `$sort`
   * is accepted (`sortable` does).
   */
  indexed?: boolean;
  /**
   * Present (true) exactly when a calendar bucket over this field passes the
   * gate: a physically filterable `number.timestamp` field (a dimension, when
   * the table declares dimensions) on an adapter with calendar buckets
   * (`bucketUnits`).
   */
  bucketable?: true;
  /**
   * Present (true) exactly when the field may be an operand of query-time
   * arithmetic (`sum(price*qty)`, `expr(a/b)`) — a plain `number` (not a
   * decimal or timestamp) that is visible and physically aggregatable — on an
   * adapter with `aggregateExpressions`.
   */
  numeric?: true;
  /**
   * Present (true) when the field is a `@db.column.derived` column: its value
   * is computed from a `@db.json` field of the same row — why it is
   * {@link readOnly}.
   */
  derived?: true;
  /**
   * Present (true) when the field is a computed view column (`@db.compute`):
   * its value is arithmetic over other fields of the view, evaluated by the
   * database — why it is {@link readOnly}. Sorting /
   * filtering follow `sortable` / `filterable`.
   */
  computed?: true;
  /**
   * Present (true) exactly when `$groupBy` on this field passes the gate:
   * physically filterable (adapter, not write-only, not encrypted) and, on a
   * table declaring dimensions or measures, a dimension.
   */
  groupable?: true;
  /**
   * Present (true) for a view's host-computed field (`@db.compute.host`): no
   * column — the host serving the view fills it after each read. Name it in
   * `$select` to receive it; it is never filterable, sortable or groupable
   * (`FIELD_HOST_COMPUTED`), and it is {@link readOnly}.
   * Its definition is in `type`, where `db.compute.host` lists the fields it
   * reads.
   */
  hostComputed?: true;
  /**
   * Only on a table with `@db.http.offline 'all'`: present (true) when
   * `$search` reads this field — what a client searches in its copy of the rows.
   */
  searchable?: true;
}

/**
 * What a client may keep of a table's rows for the time without a network
 * (`@db.http.offline`): the answers the user has `"seen"`, or `"all"` rows the
 * user may read.
 */
export type TDbOffline = "seen" | "all";

/**
 * Where an empty value is not just another value. `"unknown"`, as in SQL: a row
 * without a value matches no `$ne`, `$nin` or `$not` on the field.
 * `"unknown-last"`: and it stands last in an ascending `$sort` (PostgreSQL).
 */
export type TDbEmptyValues = "unknown" | "unknown-last";

/** Built-in CRUD operation names; map 1:1 to public method names. */
export type TCrudOp =
  | "query"
  | "pages"
  | "one"
  | "geo"
  | "insert"
  | "update"
  | "replace"
  | "remove";

/**
 * CRUD permissions advertised in `/meta`. Key absent → operation is denied or
 * not exposed. Key present → operation is allowed; the `string[]` value is the
 * accepted UniQuery control whitelist for read ops (`[]` for write ops, which
 * take no controls — presence still signals "allowed").
 */
export type TCrudPermissions = Partial<Record<TCrudOp, string[]>>;

/** Response payload for `GET /meta`. */
export interface TMetaResponse {
  searchable: boolean;
  vectorSearchable: boolean;
  /** Whether the adapter supports `geoSearch()` AND the table declares a geo index. */
  geoSearchable?: boolean;
  searchIndexes: TSearchIndexInfo[];
  primaryKeys: string[];
  preferredId: string[];
  relations: TRelationInfo[];
  fields: Record<string, TFieldMeta>;
  type: TSerializedAnnotatedType;
  actions: TDbActionInfo[];
  crud: TCrudPermissions;
  /**
   * Logical field name of the `@db.column.version` field, when the table opts
   * into optimistic concurrency control (OCC) — the key a client sends in a
   * write body / `$cas` and reads back on rows. A `@db.column` rename on the
   * field changes only the storage column, never this name. Absent for tables
   * without the annotation, i.e. last-write-wins (default) behavior.
   */
  versionColumn?: string;
  /**
   * Calendar-bucket units the adapter can group by (`{ $bucket }` in an
   * aggregate `$select`, URL `bucket(field,unit,…)`); omitted when it has
   * none.
   */
  bucketUnits?: BucketUnit[];
  /**
   * Aggregate functions the adapter renders (`{ $fn }` in an aggregate
   * `$select`, URL `sum(field)` / `countDistinct(field)` …) — see
   * `BaseDbAdapter.aggregateFns()`.
   */
  aggregateFns?: AggregateFn[];
  /**
   * Whether the adapter renders arithmetic in an aggregate `$select`
   * (`{ $expr }`, URL `expr(a/b):alias`, `sum(price*qty):alias`) — see
   * `BaseDbAdapter.supportsAggregateExpressions()`. Fields that may be
   * operands are flagged `fields[P].numeric`.
   */
  aggregateExpressions?: boolean;
  /**
   * Whether the endpoint accepts a conditional aggregate (`$where` on an
   * aggregate `$select` entry, URL `sum(amount|status=paid):paid`) — see
   * `BaseDbAdapter.supportsConditionalAggregates()`. The condition's fields
   * must be filterable (`fields[P].filterable`).
   */
  conditionalAggregates?: boolean;
  /**
   * Whether the endpoint accepts `countDistinct` over several fields (URL
   * `countDistinct(a,b):pairs`) — see `BaseDbAdapter.supportsDistinctFieldLists()`.
   */
  distinctFieldLists?: boolean;
  /**
   * Present (`false`) when the endpoint searches and totals, but not in one
   * request: a `$search` with an aggregate is refused — see
   * `BaseDbAdapter.supportsAggregateSearch()`. Absent: both work together.
   */
  aggregateSearch?: false;
  /**
   * Whether the endpoint accepts a two-level aggregate (`$from`, URL
   * `$from=($groupBy=…&$select=…)`) — the adapter's
   * `BaseDbAdapter.supportsNestedAggregates()`, unless the controller turned
   * it off.
   */
  nestedAggregates?: boolean;
  /**
   * The reading endpoints also answer `POST` with `{ "q": "<query>" }`, for a
   * query that is too long for an address.
   */
  readsByPost?: boolean;
  /**
   * Present (true) when the adapter honours a requested NULL placement in
   * sorts: the `$nulls` control (URL suffix `$sort=-amount:last`) and the
   * fields' `@db.sort.nulls` defaults (serialized in {@link type} as the
   * `db.sort.nulls` annotation) — see `BaseDbAdapter.supportsNullsPlacement()`.
   */
  nullsPlacement?: true;
  /**
   * What a client may keep of the rows for the time without a network
   * (`@db.http.offline`). Absent: no row of the table is ever kept.
   */
  offline?: TDbOffline;
  /** Only with `offline: "all"`: how the database treats an empty value (`BaseDbAdapter.emptyValues`). */
  emptyValues?: TDbEmptyValues;
}

// ── Actions ────────────────────────────────────────────────────────────────
// Declarative action descriptors surfaced via `/meta`. The server emits the
// information; UI clients render row buttons, batch toolbars, header buttons,
// or dispatch custom events based on the `processor` discriminator.

/** Where the action applies on the UI. */
export type TDbActionLevel = "table" | "row" | "rows";

/**
 * Semantic intent the UI maps to its own visual language (color, prominence).
 *
 * Suggested visual prominence (most → least): `negative` > `warning` > `primary`
 * > `positive` > `secondary`. Use `negative` for destructive ops (delete, purge),
 * `warning` for risky-but-non-destructive ops (retry payment, force recompute,
 * reset state), `primary` for the headline action, `positive` for benign
 * confirmations (approve, publish), `secondary` for everything else.
 */
export type TDbActionIntent = "positive" | "negative" | "warning" | "primary" | "secondary";

/** How the UI client should handle the action when invoked. */
export type TDbActionProcessor = "backend" | "navigate" | "custom";

/**
 * Single action descriptor in the `/meta` envelope. Flat shape — `processor`
 * is a string discriminator; `value` is its sibling and is always populated.
 *
 * - `processor: 'backend'` — UI POSTs to `value` (full HTTP path).
 * - `processor: 'navigate'` — UI routes to `value` (URL template; `$1` is the row PK).
 * - `processor: 'custom'`  — UI dispatches `value` as an event name (defaults to action `name`).
 */
export interface TDbActionInfo {
  name: string;
  label: string;
  level: TDbActionLevel;
  processor: TDbActionProcessor;
  value: string;
  icon?: string;
  intent?: TDbActionIntent;
  description?: string;
  order?: number;
  default?: boolean;
  /**
   * Confirmation prompt copy. String form is shown verbatim. Tuple form is
   * `[singular, plural]`: the UI picks `[0]` when the action will execute
   * against a single PK (always for `'row'`-level; for `'rows'`-level when the
   * current selection has exactly one PK) and `[1]` otherwise.
   *
   * Placeholder substitution is UI-resolved, not server-parsed. Conventional
   * placeholders: `$1` for the single PK (singular form) and `$N` for the
   * count (plural form), e.g. `['Delete order $1?', 'Delete $N orders?']`.
   */
  promptText?: string | [string, string];
  /**
   * Single-character keyboard shortcut hint. The server stores this verbatim
   * — choice of modifier prefix (Alt+, Ctrl+, bare key) and activation scope
   * (e.g. only when an actions dropdown is open) are UI/UX concerns. Conflict
   * resolution between actions sharing the same key is also up to the UI;
   * the server does no dedup.
   */
  shortcut?: string;
  /**
   * Stringified gate predicate (`fn.toString()`). Present only for `'row'`
   * and `'rows'` level actions whose decorator declared a `disabled` function.
   * The function is the batch shape `(rows: TRow[]) => (boolean | string)[]`
   * (sync). Per entry: truthy = disabled — test truthiness, not `=== true`; a
   * non-empty string is also the human-readable reason. The
   * UI evaluates against a level-specific scope to grey-out / hide the
   * button. The server has already enforced this predicate before the
   * action's handler ran — the server is authoritative; this field is purely
   * a UI hint. Server-evaluated reasons arrive per row in `$disabledReasons`.
   */
  disabled?: string;
  /**
   * Name of the `.as` interface the action's `@InputForm()` parameter expects
   * (the compiled class's `.name`). Present for an `@InputForm(FormType)`
   * parameter or a class-level `inputForm` entry. Clients fetch the
   * serialized schema via `GET /meta/form/:name` on the same controller and
   * render a form to collect the `input` field of the action's request
   * envelope. A class-level entry may name a form served elsewhere — then
   * {@link formUrl} is present and clients fetch it instead of `meta/form/:name`.
   */
  inputForm?: string;
  /**
   * Server-absolute path of the serialized form schema —
   * same convention as `value` for `'backend'` actions: clients prefix
   * their base URL. Present only together with {@link inputForm}, when the
   * form is served by another endpoint than this controller's
   * `meta/form/:name`; clients fetch it instead of the relative route.
   */
  formUrl?: string;
  /**
   * Present on an action another controller owns and runs (a view
   * delegating its source table's row actions): that controller's
   * server-absolute base path. `value`, `formUrl` and the per-row
   * `GET {owner}/meta/actions/:id` live there; `disabled` is not sent (the
   * row's `$actions` verdict is authoritative).
   */
  owner?: string;
  /**
   * Delegated action only: the {@link owner}'s identification field → the
   * path in THIS controller's rows that carries its value. Clients build the
   * action's `ids` from a row through it. Absent when every pair is
   * identical and is exactly this controller's `preferredId`.
   */
  idMap?: Record<string, string>;
  /**
   * `'rows'` level only: the action also accepts a query target — "every row
   * matching this filter / search" instead of a list of identifiers — of at
   * most `maxRows` rows. `url` (server-absolute) is where such a request is
   * POSTed when it is not `value` (a delegated action: this controller
   * resolves the query and runs the owner's action in batches).
   */
  queryTarget?: { maxRows: number; url?: string };
}

/**
 * Outcome of an action run over a target (a query target, or the
 * `@DbActionTarget` handler surface): how many rows the target matched, how
 * many the handler processed, and the rows left out — `skipped` by the gate
 * (disabled, out of scope, or `"stale"`: the row no longer matches the query
 * it was selected by) and `failed` as reported by the handler.
 */
export interface TDbActionTargetSummary {
  matched: number;
  processed: number;
  skipped: { id: Record<string, unknown>; reason?: string }[];
  failed: (
    | { id: Record<string, unknown>; reason?: string; status?: undefined; code?: undefined }
    | {
        id: Record<string, unknown>;
        reason: string;
        /**
         * The row was failed by an error — one the handler passed
         * to `fail()`, or the error that aborted the run while the handler held
         * the row: the HTTP status a request failing with it would answer (an
         * `HttpError`'s own; a `DbError`'s or validation error's coded answer;
         * 500 for any other error), and that answer's machine code
         * (`STORE_THROTTLED`, `CONFLICT`, …) when it has one. `reason` is then
         * the error's own (English) message — translate by `code`. A text
         * reason, no reason and `"not run"` are the other member, without it:
         * `status !== undefined` tells them apart.
         */
        status: number;
        code?: string;
      }
  )[];
  /**
   * The run stopped early: a batch failed after an earlier batch had run
   * (those stay applied). Its ids, and every id not reached, are in
   * `failed`. Absent when the run completed.
   */
  aborted?: { status: number; message: string };
  /**
   * A delegated run (a view's query target onto its source's action): the
   * `message` each batch's source handler returned, in batch order. Absent
   * when none returned one.
   */
  messages?: string[];
  /** {@link messages}, the distinct ones joined by newlines — for a toast. */
  message?: string;
}

/**
 * `GET /meta/actions/:id` (and `/meta/actions?…`) response: the row-level
 * actions the caller may run on that one row right now — the same answer
 * a row's `$actions` / `$disabledReasons` give, without a read grant.
 * Unknown and out-of-scope ids both answer `{ actions: [] }`.
 */
export interface TDbAvailableActions {
  /** Action names runnable on the row, in `/meta.actions` order. */
  actions: string[];
  /** Action name → reason, for actions disabled on the row WITH a reason. Absent when none. */
  disabledReasons?: Record<string, string>;
}

// ── CRUD Result Types ───────────────────────────────────────────────────────

export interface TDbInsertResult {
  insertedId: unknown;
}

export interface TDbInsertManyResult {
  insertedCount: number;
  insertedIds: unknown[];
}

/**
 * `insertOne` result in conflict-ignoring mode (`onConflict: 'ignore'`).
 */
export interface TDbInsertIgnoreResult {
  /** Id of the inserted row; absent when the row was skipped. */
  insertedId?: unknown;
  /** `true` when the row collided on the primary key or a unique index and was skipped. */
  conflict: boolean;
}

/**
 * `insertMany` result in conflict-ignoring mode (`onConflict: 'ignore'`):
 * `insertedCount` / `insertedIds` cover the INSERTED rows only (dense, input
 * order); `inserted` and `conflicts` map back to input indices.
 */
export interface TDbInsertManyIgnoreResult extends TDbInsertManyResult {
  /** Input index of each `insertedIds` entry. */
  inserted: number[];
  /** Input indices skipped because of a unique / primary-key conflict, ascending. */
  conflicts: number[];
}

/**
 * One slot per input row of `BaseDbAdapter.insertManyIgnore`: the inserted id,
 * or `null` for a skipped (conflicting) row.
 */
export type TDbInsertIgnoreSlot = { insertedId: unknown } | null;

/**
 * Options the table hands to `BaseDbAdapter.insertManyIgnore`.
 */
export interface TDbInsertIgnoreOptions {
  /**
   * `true` when the call joins a transaction its CALLER opened (more
   * statements may follow in it), `false` when the transaction (if any) is the
   * call's own. Adapters whose failed duplicate INSERT leaves a lock behind
   * (MySQL / InnoDB: a shared lock held to commit) look up the stored keys
   * first in that case, so no lock outlives the call. Omitted (a direct
   * adapter call): the adapter decides from `isInTransaction()`.
   */
  inCallerTransaction?: boolean;
  /**
   * Lock the stored rows the batch collides with until the transaction ends
   * (`TInsertOptions.lockConflicts`). Only sent inside a caller transaction.
   */
  lockConflicts?: boolean;
}

export interface TDbUpdateResult {
  matchedCount: number;
  modifiedCount: number;
}

/**
 * Per-call options of an adapter UPDATE.
 */
export interface TDbUpdateOptions {
  /**
   * The patch writes only `@db.column.version.exempt` fields: leave the
   * version column untouched (no `+1`). The core sets it only for CAS-free
   * patches — never together with `expectedVersion`. An adapter that ignores
   * the option keeps bumping.
   */
  keepVersion?: boolean;
  /**
   * Bounded update (`updateMany(filter, data, { limit })`):
   * write at most `limit.limit` rows, the first ones in `limit.sort` order.
   * Sent only to an adapter whose {@link BaseDbAdapter.supportsWriteLimit}
   * is `true`; the core emulates it for the others.
   */
  limit?: TDbWriteLimit;
}

/** Per-call options of an adapter `replaceOne`. */
export interface TDbReplaceOptions {
  /**
   * Physical columns (document storage: dot-paths, renames applied) the
   * replace must leave as stored. `data` holds no value for them. Sent only to
   * an adapter whose {@link BaseDbAdapter.supportsReplaceKeep} is `true`.
   */
  keep?: readonly string[];
}

/**
 * One row patch of `BaseDbAdapter.nativePatchBatch`: what `nativePatch`
 * receives for that row.
 */
export interface TDbNativePatchItem {
  /** Filter identifying the record to patch (physical names). */
  filter: _FilterExpr;
  /** The patch payload with array operations. */
  patch: unknown;
  ops?: TFieldOps;
  /** The row's `$cas` version: the patch applies only while the stored version equals it. */
  expectedVersion?: TDbVersion;
  /** `keepVersion`: skip the version bump (see {@link TDbUpdateOptions}). */
  opts?: TDbUpdateOptions;
}

/**
 * The row bound of a bounded `updateMany` / `deleteMany` as the adapter
 * receives it: physical column names, the primary key always
 * included in `sort` as the final tie-breaker so the order is total.
 */
export interface TDbWriteLimit {
  /** Positive integer — the most rows the statement may touch. */
  limit: number;
  /** Physical column → direction. Never empty. */
  sort: Record<string, 1 | -1>;
  /** Resolved NULL placement per `sort` key (see `DbControls.$nulls`). */
  nulls?: DbControls["$nulls"];
}

/** Per-call options of an adapter `deleteMany`. */
export interface TDbDeleteManyOptions {
  /** Bounded delete — see {@link TDbWriteLimit}. Sent only when `supportsWriteLimit()`. */
  limit?: TDbWriteLimit;
}

/**
 * Options of `AtscriptDbTable.updateMany` / `deleteMany`.
 * Not exposed over HTTP.
 */
export interface TBulkWriteOptions<FlatType = Record<string, unknown>> {
  /**
   * Touch at most this many matching rows (a positive integer). Loop until a
   * call reports `0` to process every match in batches.
   */
  limit?: number;
  /**
   * The order in which a bounded write picks rows (`$sort` shape). Defaults
   * to the primary key ascending; the primary key is always appended as the
   * final tie-breaker. Needs `limit`.
   */
  sort?: Partial<Record<keyof FlatType & string, 1 | -1>>;
}

export interface TDbDeleteResult {
  deletedCount: number;
}

// ── Index Types ─────────────────────────────────────────────────────────────

export type TDbIndexType = "plain" | "unique" | "fulltext" | "geo";

export interface TDbIndexField {
  name: string;
  sort: "asc" | "desc";
  weight?: number;
  /**
   * Whether the indexed field is optional (declared `field?:` in the model).
   * Resolved during index finalization. Adapters use this to make a unique
   * index "present-only" so multiple value-less rows are tolerated — matching
   * SQL's `NULLS DISTINCT` default. SQL adapters get this for free and ignore
   * the flag; MongoDB needs it to emit a partial unique index.
   */
  optional?: boolean;
  /**
   * Resolved design type of the field ('string', 'number', 'boolean', …).
   * Carried alongside {@link optional} so adapters can derive a type-correct
   * present-only filter (e.g. Mongo's `partialFilterExpression`) without
   * re-resolving the field type. Undefined when the field cannot be resolved.
   */
  designType?: string;
  /**
   * Fulltext member matched by number, never part of the physical text index
   * (integer field). Adapters exclude it from text DDL and OR one arm per
   * range the term gives it (`searchTermIntegerRanges` — the exact whole
   * number, or with {@link prefix} the decimal prefix) into their search
   * predicate; the rows those arms match rank first.
   */
  integer?: boolean;
  /**
   * Set next to {@link integer} when the field also carries
   * `@db.column.searchable 'prefix'`: the member matches by decimal prefix,
   * cut to these value bounds (`searchPrefixBounds`).
   */
  prefix?: TDbIntegerRange;
}

/** An inclusive range of integers: `min` ≤ value ≤ `max`. */
export interface TDbIntegerRange {
  min: number;
  max: number;
}

/**
 * One problem {@link AtscriptDbTable.validateRows} found: the row's position
 * in the input, the field path and the message, with the
 * `code` / `params` a write's error carries for it — the
 * validator's codes (`MIN_LENGTH`, `REQUIRED`, the `DB_VALIDATOR_MESSAGES`
 * codes, …; `custom` when the message is the app's own text), a structural
 * refusal's `DbError` code (`DEPTH_EXCEEDED`), and `FK_MISSING` for a
 * missing foreign-key target.
 */
export interface TValidateRowsError {
  index: number;
  path: string;
  message: string;
  /** Stable UPPER_SNAKE reason — translate by it (see `TError.code`). */
  code?: string;
  /** The values `message` names. */
  params?: Record<string, unknown>;
  /** `true` when `message` is the app's own text (a translator gets the text as its id). */
  custom?: boolean;
  /** The errors of each union branch, for a union value. */
  details?: TError[];
}

export interface TDbIndex {
  /** Unique key used for identity/diffing (e.g., "atscript__plain__email") */
  key: string;
  /** Human-readable index name. */
  name: string;
  /** Index type. */
  type: TDbIndexType;
  /** Ordered list of fields in the index. */
  fields: TDbIndexField[];
  /** Unique only: the error text of a write that breaks the index (`@db.index.unique`'s message). */
  message?: string;
  /**
   * Fulltext only: the text language of `@db.index.fulltext.language`.
   * Unset — the adapter's default.
   */
  language?: TDbFulltextLanguage;
  /**
   * Fulltext only: whether a search needs every term (`"all"`) or any term
   * (`"any"`), from `@db.index.fulltext.match`. Unset — the
   * adapter's default.
   */
  match?: TDbFulltextMatch;
}

/** A language of `@db.index.fulltext.language` ({@link DB_FULLTEXT_LANGUAGES}). */
export type TDbFulltextLanguage = (typeof DB_FULLTEXT_LANGUAGES)[number];

/** `@db.index.fulltext.match`: every term (`"all"`) or any term (`"any"`). */
export type TDbFulltextMatch = (typeof DB_FULLTEXT_MATCH_MODES)[number];

// ── Default Value Types ─────────────────────────────────────────────────────

/**
 * A function default (`@db.default.increment` / `.uuid` / `.now`), or
 * `"store"` (`@db.default.store`): the store fills the value
 * when an insert leaves it out — only on an adapter whose
 * `nativeDefaultFns()` lists it.
 */
export type TDbDefaultFn = "increment" | "uuid" | "now" | "store";

export type TDbCollation = "binary" | "nocase" | "unicode";

/**
 * A field's `@db.default*`. `kind: "value"` holds the literal in text form:
 * a string as written for a string field, otherwise JSON (`@db.default 0` →
 * `"0"`, `@db.default true` → `"true"` — the same as `@db.default "0"`).
 */
export type TDbDefaultValue =
  | { kind: "value"; value: string }
  | { kind: "fn"; fn: TDbDefaultFn; start?: number };

// ── ID Descriptor ───────────────────────────────────────────────────────────

export interface TIdDescriptor {
  /** Field names that form the primary key. */
  fields: string[];
  /** Whether this is a composite key (multiple fields). */
  isComposite: boolean;
}

/** A legitimate row-identifier shape: primary key or a unique index. */
export interface TIdentification {
  /** Logical (path) field names that form this identifier. */
  fields: readonly string[];
  /** `'primaryKey'` for the PK; the unique-index name otherwise. */
  source: string;
}

// ── Field Storage ──────────────────────────────────────────────────────────

export type TDbStorageType = "column" | "flattened" | "json";

/** Primitive result type of a JSON-leaf extraction (view JSON leaves, derived columns). */
export type TViewJsonType = "string" | "number" | "boolean";

/**
 * Where a `@db.column.derived` field reads its value from: a primitive leaf
 * inside a `@db.json` field of the SAME table.
 */
export interface TDerivedColumn {
  /** Logical path of the source leaf (`payload.customer.id`). */
  sourcePath: string;
  /**
   * Physical column of the JSON field the leaf lives in (relational layout:
   * `@db.column` rename applied, unqualified) — what the generated column's
   * expression reads.
   */
  sourceColumn: string;
  /** Segments inside {@link sourceColumn} down to the leaf. */
  jsonPath: string[];
  /** Declared leaf type — the extraction's type guard. */
  type: TViewJsonType;
}

// ── Field Metadata ──────────────────────────────────────────────────────────

export interface TDbFieldMeta {
  /** The dot-notation path to this field (logical name). */
  path: string;
  /** The annotated type for this field. */
  type: TAtscriptAnnotatedType;
  /** Physical column/field name (from @db.column, __-separated for flattened, or same as path). */
  physicalName: string;
  /** Resolved design type: 'string', 'number', 'boolean', 'object', 'json', etc. */
  designType: string;
  /** Whether the field is optional. */
  optional: boolean;
  /** Whether this field is part of the primary key (@meta.id). */
  isPrimaryKey: boolean;
  /** Whether this field is excluded from the DB (@db.ignore). */
  ignored: boolean;
  /** Default value from @db.default.* */
  defaultValue?: TDbDefaultValue;
  /**
   * Set by the insert only — a top-level `number.timestamp.created`, or a
   * `@db.writable.create` field and every column of one.
   * A replace keeps the stored value: SQL adapters leave the
   * column out of the replace's assignment, document adapters carry it over.
   */
  insertOnly?: boolean;
  /**
   * How this field is stored in the database.
   * - 'column': a standard scalar column (default for primitives)
   * - 'flattened': a leaf scalar from a flattened nested object
   * - 'json': stored as a single JSON column (arrays, @db.json fields)
   */
  storage: TDbStorageType;
  /**
   * For flattened fields: the dot-notation path (same as `path`).
   * E.g., for physicalName 'contact__email', this is 'contact.email'.
   * Undefined for non-flattened fields.
   */
  flattenedFrom?: string;
  /** Old physical column name from @db.column.renamed (for rename migration). */
  renamedFrom?: string;
  /** Collation from @db.column.collate (e.g. 'nocase', 'binary', 'unicode'). */
  collate?: TDbCollation;
  /**
   * Whether this field is index-backed: it participates in an explicit index
   * (@db.index.plain, @db.index.unique, @db.index.fulltext) OR is a primary key
   * or unique field (which are always index-backed — Mongo `_id`, SQL PK/unique
   * constraints — even without an explicit `@db.index*`).
   */
  isIndexed?: boolean;
  /** Literal currency code from `@db.amount.currency 'EUR'` / `@db.amount.minor 'EUR'`. */
  currencyCode?: string;
  /** Sibling field path from `@db.amount.currency.ref 'fieldName'` / `@db.amount.minor.ref`. */
  currencyRefField?: string;
  /** Literal unit-of-measure from `@db.unit 'kg'`. */
  unitCode?: string;
  /** Sibling field path from `@db.unit.ref 'fieldName'`. */
  unitRefField?: string;
  /**
   * For FK fields: the resolved field metadata of the referenced (target) PK column.
   * Adapters use this in `typeMapper` to produce matching DB types for FK columns
   * (e.g., `typeMapper(field.fkTargetField)` to inherit the target PK's DB type).
   * Undefined for non-FK fields or when the target cannot be resolved.
   */
  fkTargetField?: TDbFieldMeta;
  /**
   * For a view column that holds a table field's values — the column it
   * reads, or the `min` / `max` over it, through views over views: that
   * field's metadata. The column has its storage: adapters decide
   * engine-specific value conversions (a native temporal column, a DECIMAL
   * read as text) from it, never from the view field's own annotations.
   * Undefined for table fields and for view columns with values of their own
   * (`count`, `sum`, `avg`, `@db.compute`, an external view's columns).
   */
  viewSourceField?: TDbFieldMeta;
  /**
   * The time field of a `@db.mongo.timeseries` table. MongoDB stores it as a
   * date; the value is epoch milliseconds everywhere else. Set on the table's
   * field only — of a view column, read {@link viewSourceField}.
   */
  timeSeriesTime?: true;
  /**
   * `@db.encrypted` — the value is AES-256-GCM encrypted by the core layer
   * before reaching the adapter. Adapters must map the column to an unbounded
   * text type and veto filtering/sorting (`canFilterField`/`canSortField`).
   * The descriptor's `designType` is forced to `'string'` (ciphertext envelope);
   * the declared type stays available via `type` for validation.
   */
  encrypted?: boolean;
  /**
   * An object, array or JSON value with a sealed field inside
   * (`@db.writeOnly` / `@db.encrypted`): the path of the first one. Such a
   * value is no `$groupBy` key and no aggregate operand.
   */
  sealedField?: string;
  /**
   * The field's declared type is the `db.geoPoint` primitive (`[lng, lat]` tuple).
   * Adapters map this to their native geo storage (e.g. MongoDB GeoJSON Point).
   */
  isGeoPoint?: boolean;
  /**
   * `@db.column.derived`: the value is computed from a JSON
   * leaf of the same row. Relational adapters store it as a generated column
   * (`physicalName` is that column); document adapters store nothing —
   * `physicalName` is the source's document path, which filters, sorts,
   * projections and indexes address, and reads fill the field from it.
   * Never written: write payloads drop it, `$inc` / `$dec` / `$mul` on it are
   * rejected.
   */
  derived?: TDerivedColumn;
  /**
   * A computed view column (`@db.compute`): `operands` are the
   * logical paths of the view fields its value is computed from — transitive
   * (a computed operand is replaced by its own operands), never computed
   * themselves. `via` lists the intermediate computed fields the value is
   * computed through (transitively; empty when every leaf is a plain field).
   * Read-only; a computed field must not be visible when one of its operands
   * or `via` fields is hidden (the same rule as the `@db.writeOnly` seal —
   * `priority = x * 100 + rank` would otherwise give back a hidden `rank`).
   */
  computed?: { operands: readonly string[]; via: readonly string[] };
  /**
   * A host-computed view field (`@db.compute.host`): no
   * column (`ignored` is `true`) — the host serving the view fills it after
   * the read. `inputs` are the view fields it reads (empty for a bare
   * marker), which list every field whose data the value may reveal.
   */
  hostComputed?: { inputs: readonly string[] };
}

// ── Value Formatters ─────────────────────────────────────────────────────

export interface TValueFormatterPair {
  /**
   * Converts a JS value to storage representation (write + filter paths).
   * Optional: a read-only pair leaves writes as they are.
   */
  toStorage?: (value: unknown) => unknown;
  /** Converts a storage value back to JS representation (read path). */
  fromStorage: (value: unknown) => unknown;
}

// ── Foreign Key Types ────────────────────────────────────────────────────

export type TDbReferentialAction = "cascade" | "restrict" | "noAction" | "setNull" | "setDefault";

export interface TDbForeignKey {
  /** FK field names on this table (local columns). */
  fields: string[];
  /** Target table name (from the chain ref's type @db.table annotation). */
  targetTable: string;
  /** Target field names on the referenced table. */
  targetFields: string[];
  /**
   * Physical column names of {@link fields} (after `@db.column` renames and
   * flattening), in the same order. Use these for DDL, constraint sync, the
   * FK diff and the schema snapshot; `fields` stays logical (query / relation
   * pairing). Absent → same as `fields`.
   */
  physicalFields?: string[];
  /**
   * Physical column names of {@link targetFields} on the referenced table
   * (its `@db.column` renames), in the same order. Absent → same as `targetFields`.
   */
  physicalTargetFields?: string[];
  /**
   * `@db.schema` of the referenced table, when it declares one — SQL DDL
   * qualifies `REFERENCES` with it (a table in another schema). Not part of
   * the schema snapshot.
   */
  targetSchema?: string;
  /** Lazy reference to the target annotated type (for on-demand table resolution). */
  targetTypeRef?: () => TAtscriptAnnotatedType;
  /** Alias grouping FK fields (if any). */
  alias?: string;
  /** Referential action on delete. */
  onDelete?: TDbReferentialAction;
  /** Referential action on update. */
  onUpdate?: TDbReferentialAction;
}

// ── Schema Sync Types ────────────────────────────────────────────────────

/** Describes an existing column in the database (from introspection). */
export interface TExistingColumn {
  name: string;
  type: string;
  notnull: boolean;
  pk: boolean;
  /** Serialized default value (e.g., "'active'", "NULL"). */
  dflt_value?: string;
  /** The live collation of a text column, as the adapter's `columnCollation()` names it. */
  collation?: string;
  /**
   * `true` for a generated (computed) column — what a `@db.column.derived`
   * field is stored as on relational adapters. Adapters that introspect it
   * set it (SQLite `table_xinfo.hidden`, MySQL `EXTRA`, PostgreSQL
   * `is_generated`); the column diff then decides kind changes by it.
   */
  generated?: boolean;
}

/**
 * Why a `@db.column.derived` column is dropped and re-added by schema sync:
 * `kind` — a regular column became derived or a derived one became regular;
 * `expression` — the source column, path or leaf type changed (compared with
 * the stored snapshot); `type` — the mapped column type differs.
 */
export type TDerivedChangeReason = "kind" | "expression" | "type";

/**
 * One column {@link BaseDbAdapter.copyFromJsonColumn} fills from the JSON
 * text of a column the previous layout stored a whole value in.
 */
export interface TJsonCopyTarget {
  /** Physical column to fill. */
  column: string;
  /** Path of the value inside the source JSON (logical property names). */
  path: readonly string[];
  /**
   * How the value is read: `text` — a scalar as text, cast to the column
   * type; `boolean` — a JSON boolean; `json` — the sub-value as JSON.
   */
  kind: "text" | "boolean" | "json";
  field: TDbFieldMeta;
}

/** Result of comparing desired schema against existing database columns. */
export interface TColumnDiff {
  added: TDbFieldMeta[];
  removed: TExistingColumn[];
  renamed: Array<{ field: TDbFieldMeta; oldName: string }>;
  typeChanged: Array<{ field: TDbFieldMeta; existingType: string }>;
  nullableChanged: Array<{ field: TDbFieldMeta; wasNullable: boolean }>;
  defaultChanged: Array<{ field: TDbFieldMeta; oldDefault?: string; newDefault?: string }>;
  /** `@db.column.collate` fields whose column compares otherwise. Absent when there is none. */
  collationChanged?: Array<{ field: TDbFieldMeta; from: string; to: string }>;
  conflicts: Array<{ field: TDbFieldMeta; oldName: string; conflictsWith: string }>;
  /**
   * Derived columns whose live column no longer matches the model and must
   * be dropped and re-added (a generated column's expression cannot be
   * altered in place): `kind` — a regular column became derived or a derived
   * one became regular (the column-drop policy applies: normal mode rebuilds,
   * safe mode skips); `expression` — the source path or leaf type in the
   * stored snapshot differs (engines normalize expression text, so the
   * snapshot is the baseline); `type` — the mapped column type differs.
   * Absent (or empty) when nothing changed.
   *
   * Invariant: a derived field, and a live generated column, is reported
   * HERE only — never in `typeChanged`, `nullableChanged` or
   * `defaultChanged` (a generated column is nullable and has no DEFAULT). On
   * nested-object adapters derived fields are not part of the diff at all
   * (`TableMetadata.columnDescriptors` leaves them out: they store nothing
   * there), so `added` never carries one either.
   */
  derivedChanged?: Array<{ field: TDbFieldMeta; reason: TDerivedChangeReason }>;
  /**
   * The primary-key FIELD SET differs between the live table and the model
   * (set semantics — a composite-key reorder is not a change, consistent with
   * the schema hash). Column names are physical; a renamed PK column is
   * compared under its new name. Only reported when the table exists.
   */
  primaryKeyChanged?: TPrimaryKeyChange;
}

// ── Schema Sync: primary keys & FK introspection ─────────

/** Old and new primary-key column sets of a table whose key definition moved. */
export interface TPrimaryKeyChange {
  /** Physical PK columns currently in the database (after rename mapping). */
  from: string[];
  /** Physical PK columns the model declares. */
  to: string[];
}

/**
 * A live foreign-key constraint as introspected from the database
 * (outbound: declared on the table that owns it).
 */
export interface TExistingForeignKey {
  /** Local (referencing) columns, in constraint order. */
  fields: string[];
  /** Referenced table name. */
  targetTable: string;
  /** Referenced columns, in constraint order. */
  targetFields: string[];
}

/**
 * A live foreign key that REFERENCES a given table (inbound edge), as returned
 * by `BaseDbAdapter.getReferencingForeignKeys(tableName)`.
 */
export interface TReferencingForeignKey {
  /** The referencing (child) table. */
  table: string;
  /** Referencing columns on `table`, in constraint order. */
  fields: string[];
  /** Referenced columns on the queried table, in constraint order. */
  targetFields: string[];
}

/** Kind of a physical database object, as returned by `BaseDbAdapter.getObjectKind`. */
export type TDbObjectKind = "table" | "view" | "materialized";

/** Options accepted by `BaseDbAdapter.ensureTable`. */
export interface TEnsureTableOptions {
  /**
   * Table names whose inline FOREIGN KEY constraints must be omitted from
   * CREATE TABLE — the constraints are added afterwards by `syncForeignKeys()`.
   * Schema sync passes the members of a foreign-key cycle so they can be
   * created in any order, and the table itself when it refers to itself (the key may
   * point at a unique field, whose index comes after the table).
   */
  deferForeignKeysTo?: ReadonlySet<string>;
}

/**
 * Options accepted by `BaseDbAdapter.syncIndexes`: indexes
 * that stay as they are because safe mode skipped the change they depend on
 * (`entry.skipped`) — it is pending, applied by the next run without `safe`.
 */
export interface TSyncIndexesOptions {
  /**
   * The primary-key rebuild is skipped (`'pk-rebuild'`): an adapter whose
   * key is an index (MongoDB's `__pk` unique index) keeps the live one.
   */
  keepPrimaryKey?: boolean;
  /**
   * Physical columns whose type change is skipped (`'recreate'`): indexes
   * over them are neither dropped, replaced nor created.
   */
  keepColumns?: readonly string[];
}

/**
 * One managed index `syncIndexes` creates (`add`), drops (`drop`) or drops
 * and recreates because its definition drifted (`rebuild`) — returned by
 * `BaseDbAdapter.syncIndexes` / `planIndexes` and reported on schema-sync
 * entries (`entry.indexChanges`). `name` is the physical index name (or the
 * adapter's artifact for it, e.g. SQLite's FTS5 table).
 */
export interface TIndexChange {
  name: string;
  /** `rename`: the index had another name; nothing was built. */
  action: "add" | "drop" | "rebuild" | "rename";
}

/**
 * One foreign key `syncForeignKeys` adds to the live table (missing there,
 * e.g. dropped by hand) or drops from it (not in the model) — matched by
 * the sorted local columns. `targetTable` is set for an added constraint;
 * a dropped one may leave it out.
 */
export interface TForeignKeyChange {
  fields: string[];
  targetTable?: string;
  action: "add" | "drop";
}

/** Result of applying column diff to the database. */
export interface TSyncColumnResult {
  added: string[];
  renamed: string[];
}

/** A single table-level option in unified key-value format. */
export interface TExistingTableOption {
  key: string;
  value: string;
}

/** Result of comparing desired table options against existing ones. */
export interface TTableOptionDiff {
  changed: Array<{
    key: string;
    oldValue: string;
    newValue: string;
    /** Whether applying this change requires dropping and recreating the table. */
    destructive: boolean;
    /**
     * The rows the database deletes by itself once the change is made (a
     * shorter expiry), as a sentence. Schema sync warns with it, and safe mode
     * leaves the change out.
     */
    losesRows?: string;
  }>;
}

/** What schema sync is about to change on a table, nothing on a new one (`BaseDbAdapter.syncRefusals`). */
export interface TSyncChanges {
  /** The column changes; absent when the adapter's columns are not compared. */
  diff?: TColumnDiff;
  /** The table-option changes, `destructive` ones marked. */
  options?: TTableOptionDiff | null;
  /** The table's current name when this sync renames it. */
  renamedFrom?: string;
  /** `@db.sync.method` of the table. */
  syncMethod?: "drop" | "recreate";
  /** Safe mode: removed columns stay. */
  safe: boolean;
}

// ── Metadata Overrides ───────────────────────────────────────────────────

/**
 * Adapter-provided metadata adjustments applied atomically during the
 * build pipeline, before field descriptors are built.
 *
 * Replaces the old pattern where adapters mutated metadata via
 * back-references (`this._table.addPrimaryKey()`, etc.).
 */
export interface TMetadataOverrides {
  /** Fields to add as primary keys. */
  addPrimaryKeys?: string[];
  /** Fields to remove from primary keys. */
  removePrimaryKeys?: string[];
  /** Fields to register as having a unique constraint. */
  addUniqueFields?: string[];
  /**
   * Multi-field unique keys (logical paths) the adapter enforces with an index
   * of its own — no field of one is unique alone (MongoDB: a composite
   * `@meta.id` beside an explicit `_id`, indexed as one `__pk` key).
   */
  addUniqueKeys?: string[][];
  /** Synthetic fields to inject into flatMap (e.g. MongoDB's `_id`). */
  injectFields?: Array<{ path: string; type: TAtscriptAnnotatedType }>;
}

// ── Table Resolver ───────────────────────────────────────────────────────

/**
 * Callback that resolves an annotated type to a queryable table instance.
 * Required for `$with` relation loading — each table needs to query related tables.
 *
 * Typically provided by the driver/registry (e.g. `DbSpace.getTable`).
 */
export type TTableResolver = (
  type: TAtscriptAnnotatedType,
) =>
  | Pick<
      AtscriptDbTableLike,
      | "findMany"
      | "loadRelations"
      | "primaryKeys"
      | "preferredId"
      | "relations"
      | "foreignKeys"
      | "isValidFieldPath"
    >
  | undefined;

/** Minimal table interface used by the table resolver. Avoids circular dependency with AtscriptDbTable. */
export interface AtscriptDbTableLike {
  findMany(query: unknown): Promise<Array<Record<string, unknown>>>;
  loadRelations(rows: Array<Record<string, unknown>>, withRelations: WithRelation[]): Promise<void>;
  primaryKeys: readonly string[];
  preferredId: readonly string[];
  relations: ReadonlyMap<string, TDbRelation>;
  foreignKeys: ReadonlyMap<string, TDbForeignKey>;
  getMetadata(): TableMetadata;
  isValidFieldPath(path: string): boolean;
}

// ── Write Table Resolver ─────────────────────────────────────────────────

/**
 * Nested FROM re-entry option (internal): pins every child's foreign key
 * `field` to its parent in the write's row filter; a `strict` item that
 * matches nothing → `CONFLICT`.
 * @internal
 */
export interface TNestedOwner {
  field: string;
  strict?: ReadonlyArray<boolean>;
}

/** Minimal writable table interface for nested creation/update. */
export interface AtscriptDbWritable {
  insertOne(
    payload: Record<string, unknown>,
    opts?: { maxDepth?: number },
  ): Promise<TDbInsertResult>;
  insertMany(
    payloads: Array<Record<string, unknown>>,
    opts?: {
      maxDepth?: number;
      _depth?: number;
      /** @internal Receives the rows as written (defaults applied), aligned with `insertedIds`. */
      _insertedRows?: Array<Record<string, unknown>>;
    },
  ): Promise<TDbInsertManyResult>;
  replaceOne(
    payload: Record<string, unknown>,
    opts?: { maxDepth?: number },
  ): Promise<TDbUpdateResult>;
  bulkReplace(
    payloads: Array<Record<string, unknown>>,
    opts?: { maxDepth?: number; _depth?: number; _ownedBy?: TNestedOwner },
  ): Promise<TDbUpdateResult>;
  updateOne(
    payload: Record<string, unknown>,
    opts?: { maxDepth?: number },
  ): Promise<TDbUpdateResult>;
  bulkUpdate(
    payloads: Array<Record<string, unknown>>,
    opts?: { maxDepth?: number; _depth?: number; _ownedBy?: TNestedOwner },
  ): Promise<TDbUpdateResult>;
  findOne(query: unknown): Promise<Record<string, unknown> | null>;
  /**
   * @internal Whether an insert fills `field`'s default in the SDK (a value
   * default, or a function default the adapter does not generate natively) —
   * so the written row carries it. Absent → treated as `false`.
   */
  fillsDefaultOnInsert?(field: string): boolean;
  count(query: { filter: Record<string, unknown> }): Promise<number>;
  deleteMany(filter: unknown): Promise<TDbDeleteResult>;
  /** Pre-validate items (type + FK constraints) without inserting them. */
  preValidateItems(
    items: Array<Record<string, unknown>>,
    opts?: { excludeFkTargetTable?: string | ReadonlySet<string> },
  ): Promise<void>;
  /**
   * @internal The pre-write checks of one level BELOW a nested write's root,
   * on the `entries` this table will insert / replace / patch there — run by
   * the root before its own write. Absent → that level is checked when it is
   * written.
   */
  _preflightNested?(entries: Array<Record<string, unknown>>, opts: TNestedPreflight): Promise<void>;
}

/**
 * Options of {@link AtscriptDbWritable._preflightNested}. `stage: "links"`
 * runs before the root writes anything (every link resolvable, existing VIA
 * targets stored, the relation shapes the level can write); `stage: "fks"`
 * where the root pre-validates its own children (foreign keys of the rows the
 * level inserts). `checkFks`: also check `entries`' own foreign keys.
 * @internal
 */
export interface TNestedPreflight {
  mode: "insert" | "replace" | "patch";
  stage: "links" | "fks";
  maxDepth: number;
  /** The depth `entries` are written at. */
  depth: number;
  checkFks?: boolean;
  /**
   * Tables the write creates rows in (the root's included): foreign keys to
   * them are left to the level that writes, when those rows exist.
   */
  excludeFkTargetTables?: ReadonlySet<string>;
  /** FROM children: the foreign-key fields the write links them to their parent by. */
  linkFields?: readonly string[];
}

/**
 * Callback that resolves an annotated type to a writable table instance.
 * Used for nested creation — inserting related records inline.
 */
export type TWriteTableResolver = (
  type: TAtscriptAnnotatedType,
) => (AtscriptDbTableLike & AtscriptDbWritable) | undefined;

// ── Cascade Types ────────────────────────────────────────────────────────

/**
 * A child table that may need cascade/setNull processing when a parent is deleted.
 * Returned by the cascade resolver.
 */
export interface TCascadeTarget {
  /**
   * FK on the child table that references the parent being deleted; a key
   * without an `onDelete` action has `onDelete` undefined.
   */
  fk: TDbForeignKey;
  /** Name of the child table that holds this FK. */
  childTable: string;
  /** Delete matching child records (goes through AtscriptDbTable for recursive cascade). */
  deleteMany(filter: Record<string, unknown>): Promise<TDbDeleteResult>;
  /** What `setDefault` sets the FK fields to: each column's default, `null` without one. */
  defaults?(): Record<string, unknown>;
  /** Update matching child records (for setNull / setDefault — sets the FK fields). */
  updateMany(
    filter: Record<string, unknown>,
    data: Record<string, unknown>,
  ): Promise<TDbUpdateResult>;
  /** Count matching child records (for restrict — check existence before delete). */
  count(filter: Record<string, unknown>): Promise<number>;
}

/**
 * Callback that finds all child tables with FKs pointing to a given parent
 * table — every key, with or without an `onDelete` action. Used by
 * AtscriptDbTable to implement application-level cascade deletes.
 */
export type TCascadeResolver = (tableName: string) => TCascadeTarget[];

// ── FK Validation Types ──────────────────────────────────────────────────

/**
 * Minimal interface for querying a target table during FK validation.
 * Only `count` is needed — we check if the referenced record exists.
 */
export interface TFkLookupTarget {
  count(filter: Record<string, unknown>): Promise<number>;
  /**
   * The rows matching `filter`, projected to `fields` — lets
   * `validateRows({ fk: true })` diff existing keys in memory. Optional: a
   * target without it is counted instead.
   */
  find?(
    filter: Record<string, unknown>,
    fields: readonly string[],
  ): Promise<Array<Record<string, unknown>>>;
}

/**
 * Callback that resolves a table name to a queryable target for FK validation.
 * Returns undefined if the target table is not registered in the space.
 */
export type TFkLookupResolver = (tableName: string) => TFkLookupTarget | undefined;

// ── Relation Types ───────────────────────────────────────────────────────

export interface TDbRelation {
  /**
   * Direction: 'to' (FK is local), 'from' (FK is remote), 'via' (M:N
   * junction), or 'store' (`@db.rel.store`): no foreign key —
   * the store correlates the rows; `isArray` is the cardinality.
   */
  direction: "to" | "from" | "via" | "store";
  /** The alias used for pairing (if any). */
  alias?: string;
  /** Target type's annotated type reference. */
  targetType: () => TAtscriptAnnotatedType;
  /** Whether this is an array relation (one-to-many). */
  isArray: boolean;
  /** Junction type reference for 'via' (M:N) relations. */
  viaType?: () => TAtscriptAnnotatedType;
  /**
   * `@db.rel.filterable` — HTTP clients may filter the parent rows by this
   * relation (`{ nav: { $some | $none: … } }`). Server-side code may always.
   */
  filterable?: boolean;
  /**
   * `@db.rel.filter` condition: part of the relation's meaning — applied when
   * the relation is loaded (`$with`) and inside relational predicates.
   */
  filter?: AtscriptQueryNode;
}

// ── Write semantics (Group B: payload aliases + validated-stage guard contexts) ──

/**
 * `true` when `D` carries no field list (an untyped table: `unknown`, or a
 * string-indexed record) — its write payloads accept any object.
 */
type TDbOpenData<D> = unknown extends D ? true : string extends keyof D ? true : false;

/** A column value on a write: optional columns additionally accept `null`. */
type TDbWriteValue<V> = undefined extends V ? V | null : V;

/** A write payload: `Closed` for a typed table, any object for an untyped one. */
type TDbWritePayload<D, Closed> = TDbOpenData<D> extends true ? object : Closed;

/**
 * The array patch operators a top-level array column takes in a patch.
 * `$update` / `$remove` match object elements by their
 * `@expect.array.key` fields; `$remove` matches primitive elements by value
 * (`$update` changes nothing without key fields). A `@db.json` array is
 * stored whole: send the new array, the operators are rejected. In
 * `updateMany` the operators apply to each matched row's own stored array.
 */
export type TDbArrayOps<E> = TArrayPatch<E[]>;

/**
 * A part of a nested object in a patch, for `@db.patch.strategy 'merge'`. The types do not carry
 * the strategy: elsewhere the validator refuses an object without its required fields.
 */
type TDbPatchPart<V> = V extends string | number | boolean | bigint | Date | readonly unknown[]
  ? never
  : { [K in keyof V]?: TDbPatchValue<V[K]> };

/**
 * A column value in a patch: the value, a numeric operator on number columns, array operators on
 * arrays, a part of a nested object.
 */
type TDbPatchValue<V> =
  | TDbWriteValue<V>
  | TDbPatchPart<NonNullable<V>>
  | (NonNullable<V> extends number ? TDbFieldOp : never)
  | (NonNullable<V> extends ReadonlyArray<infer E> ? TDbArrayOps<E> : never);

/**
 * An id as an object: the fields of the primary key or of a unique index,
 * `{ email }` / `{ tenantId, slug }`. The types do not carry which fields are
 * unique, so any of the row's own (`Own`) compiles; a read by fields that
 * identify nothing answers no row.
 */
export type DbRowKey<Own> = object & { [K in keyof Own]?: NonNullable<Own[K]> };

/** `D`'s key `K` is a navigation property of the static map `Nav` ({@link NavPropsOf}). */
type TDbNavKey<K, Nav> = string extends keyof Nav ? false : K extends keyof Nav ? true : false;

/** The rows a navigation property (`typeof Target` or `(typeof Target)[]`) takes on an insert / a replace. */
type TDbNestedRows<Target> =
  Target extends ReadonlyArray<infer E> ? TDbNestedRow<E>[] : TDbNestedRow<Target>;

type TDbNestedRow<T> = T extends TAtscriptAnnotatedType
  ? DbInsert<TAtscriptDataType<T>, NavPropsOf<T>>
  : never;

/**
 * What a navigation property takes in a patch: a list relation rows or the patch
 * operators, a single one the patch of its table (the version is checked at the root only).
 */
type TDbNavPatch<Target> =
  Target extends ReadonlyArray<infer E>
    ? TDbNestedRow<E>[] | TDbArrayOps<TDbNestedRow<E>>
    : Target extends TAtscriptAnnotatedType
      ? TDbWritePayload<
          TAtscriptDataType<Target>,
          TDbPatchFields<TAtscriptDataType<Target>, NavPropsOf<Target>>
        >
      : never;

/** The fields of a {@link DbPatch}. */
type TDbPatchFields<D, Nav> = {
  [K in keyof D]?: TDbNavKey<K, Nav> extends true
    ? TDbNavPatch<NonNullable<Nav[K & keyof Nav]>> | Extract<TDbWriteValue<D[K]>, null | undefined>
    : TDbPatchValue<D[K]>;
};

/** A field of a full row: the column value; a navigation property takes its table's insert payload. */
type TDbRowValue<D, K extends keyof D, Nav> =
  TDbNavKey<K, Nav> extends true
    ? | TDbNestedRows<NonNullable<Nav[K & keyof Nav]>>
      | Extract<TDbWriteValue<D[K]>, null | undefined>
    : TDbWriteValue<D[K]>;

/**
 * The version column's key (the type-only `static __version` of a type with a
 * `@db.column.version` field); `never` for a type without one.
 */
export type VersionKeyOf<T> = T extends { __version: infer V extends string }
  ? string extends V
    ? never
    : V
  : never;

/**
 * Write payload for inserts: every key optional, and optional
 * columns additionally accept `null` (an explicit NULL — `undefined` means
 * "absent" and is dropped before the row reaches defaults or validation).
 * No field operators and no `$cas`. A value of the table's own interface type
 * fits; on an untyped table any object does.
 *
 * `Nav` — the type's navigation properties (`NavPropsOf<typeof Order>`; a
 * table passes its own): rows given through one take the insert payload of
 * their own table, at every depth. Without it they take the full row type.
 */
export type DbInsert<D, Nav = Record<string, never>> = TDbWritePayload<
  D,
  { [K in keyof D]?: TDbRowValue<D, K, Nav> }
>;

/**
 * Write payload for patch paths: every key optional, and optional columns
 * additionally accept `null` (an explicit NULL). A number
 * column also takes `$inc` / `$dec` / `$mul` ({@link TDbFieldOp}), a
 * top-level array column the array operators ({@link TDbArrayOps}), and the
 * payload a `$cas` version check. A value of the table's own interface type
 * fits; on an untyped table any object does.
 *
 * `Nav` — as in {@link DbInsert}: the rows of a relation's operators
 * (`$insert`, `$upsert`, …) take the insert payload of their own table, a single
 * relation the patch of its table.
 */
export type DbPatch<D, Nav = Record<string, never>> = TDbWritePayload<
  D,
  TDbPatchFields<D, Nav> & { $cas?: TDbCas }
>;

/** The keys a full row may leave out: the version column, and the navigation properties. */
type TDbLooseKey<D, Nav, Version> =
  | Version
  | (string extends keyof Nav ? never : Extract<keyof D, keyof Nav>);

/**
 * Write payload for full-row replace paths: required keys stay required,
 * optional columns additionally accept `null` (explicit NULL); `$cas` checks
 * the version. On an untyped table any object fits.
 *
 * `Nav` — as in {@link DbInsert}: a related row is replaced or created, so it
 * takes the insert payload of its own table, and a relation left out stays as
 * it is. `Version` — the version column's
 * key ({@link VersionKeyOf}), which may be left out: the last write wins.
 */
export type DbRow<D, Nav = Record<string, never>, Version = never> = TDbWritePayload<
  D,
  ([TDbLooseKey<D, Nav, Version>] extends [never]
    ? { [K in keyof D]: TDbRowValue<D, K, Nav> }
    : {
        [K in keyof D as K extends TDbLooseKey<D, Nav, Version> ? never : K]: TDbRowValue<
          D,
          K,
          Nav
        >;
      } & {
        [K in keyof D as K extends TDbLooseKey<D, Nav, Version> ? K : never]?: TDbRowValue<
          D,
          K,
          Nav
        >;
      }) & { $cas?: TDbCas }
>;

/** Built-in write actions a moost-db `AsDbController` endpoint performs. */
export type TDbWriteAction =
  | "insert"
  | "insertMany"
  | "replace"
  | "replaceMany"
  | "update"
  | "updateMany";

/**
 * Context handed to a write {@link TWriteOptions.guard} — and
 * through it to `AsDbController.guardWrite()`. The table invokes the guard
 * exactly once, inside its own transaction, after `undefined`-pruning,
 * defaults and validation and before encryption / nested-relation phases.
 */
export interface TDbWriteGuardContext<Row = Record<string, unknown>> {
  /** The table method the guard runs for (`insertOne` → `insert`, `insertMany` → `insertMany`, …). */
  readonly action: TDbWriteAction;
  /**
   * insert/replace: validated rows with SDK-side defaults applied (plaintext,
   * nav data still attached); update: validated patches with the identifying
   * PK/unique fields present and `$cas` removed. Mutate in place to enrich —
   * the table re-validates the rows after the guard.
   */
  readonly rows: Row[];
  /**
   * Parallel to `rows`: expected version lifted from `$cas`, or `undefined`
   * (a string on a `@db.column.version.token` table).
   */
  readonly expectedVersions: ReadonlyArray<TDbVersion | undefined>;
  /**
   * Lazy, memoised pre-image of `rows[i]` by its identifying filter, read
   * inside the transaction. Identified exactly like the write (primary key
   * first, then a unique index), so it is always the row the
   * write targets. `null` when the row is missing OR when it carries
   * no identifying key yet (e.g. auto-increment inserts) — never throws.
   */
  current(i: number): Promise<Row | null>;
  /**
   * Every row's pre-image in ONE read: parallel to `rows`,
   * each entry exactly what `current(i)` resolves to — a single `findMany`
   * by the rows' record filters inside the transaction, which fills the
   * same per-index memo (an index `current(i)` already read is reused, a
   * later `current(i)` reads nothing). Prefer it over a `current(i)` loop
   * for batches.
   */
  currentAll(): Promise<Array<Row | null>>;
  /**
   * The exact filter the write identifies `rows[i]` by —
   * its primary key, else the unique index it carries (see `current(i)`),
   * each naming at most ONE row — or `null` when the row has no identifying
   * key yet (e.g. an auto-increment insert). The filter `current(i)` reads
   * by; memoised per index on first use (change a row's identifying fields
   * before asking, not after). Combine it with a policy filter to check
   * the batch in the database without reading it — every targeted row
   * matches `policy` iff `count({ $and: [{ $or: filters }, policy] })`
   * equals the number of DISTINCT filters (a missing row counts as a miss).
   */
  filterFor(i: number): _FilterExpr | null;
  /**
   * The fields (dot-paths) a replace of `rows[i]` leaves as stored — the row
   * it leaves behind holds the values of `current(i)` there: the insert-only
   * ones (`@db.writable.create`, `number.timestamp.created`) and those of
   * {@link TWriteOptions.keep} the row carries no value for. `[]` for every
   * other write. A foreign key a nested to-one object of the row sets is not
   * among them.
   */
  keptFields(i: number): readonly string[];
}

/**
 * Context handed to a delete {@link TDeleteOptions.guard} —
 * and through it to `AsDbController.guardRemove()`. Runs inside the table's
 * transaction; an id that resolves to no filter never reaches the guard
 * (`deleteOne` answers `{ deletedCount: 0 }`).
 */
export interface TDbRemoveGuardContext<Row = Record<string, unknown>> {
  /** The id `deleteOne` was called with. */
  readonly id: unknown;
  /**
   * The exact filter the delete targets — `table.resolveRowFilter(id)`, pinned
   * inside the transaction (primary key first). Never null here.
   */
  readonly filter: _FilterExpr;
  /** Lazy, memoised pre-image of the row about to be deleted (`null` when missing). */
  current(): Promise<Row | null>;
}

/** A validated-stage write guard — see {@link TWriteOptions.guard}. */
export type TDbWriteGuard<Row = Record<string, unknown>> = (
  ctx: TDbWriteGuardContext<Row>,
) => void | Promise<void>;

/** A validated-stage delete guard — see {@link TDeleteOptions.guard}. */
export type TDbRemoveGuard<Row = Record<string, unknown>> = (
  ctx: TDbRemoveGuardContext<Row>,
) => void | Promise<void>;

/** Options of `AtscriptDbTable.touchMany`. */
export interface TTouchManyOptions {
  /**
   * `'all'` (default): every key must match its stored version — a stale or
   * missing row throws `DbError("CAS_MISMATCH")` and no version moves.
   * `'any'`: bump whatever matches and report the honest counts.
   */
  require?: "all" | "any";
}

/**
 * Options of `insertOne/Many`, `replaceOne` / `bulkReplace`, `updateOne` / `bulkUpdate`.
 * `isFieldVisible` (see {@link TIdResolveOptions}) applies to the
 * top-level rows only — a payload without its primary key identifies through
 * a unique index; nested-relation writes ignore it.
 *
 * The nested re-entries a deep write performs on related tables get neither
 * `guard`, `check` nor `isFieldVisible` — they run with the table's own
 * integrity rules only (a nested write touches only rows related to the
 * record being written). A permission layer that must authorize related
 * tables rejects nested payloads up front.
 */
export interface TWriteOptions<Row = Record<string, unknown>> extends TIdResolveOptions {
  /** Nested-relation write recursion limit (default 3). */
  maxDepth?: number;
  /**
   * Count a `@db.rel.to` object as a level of `@db.depth.limit` too: without
   * the annotation the payload may not create or change the row the relation
   * points to. For a payload an untrusted client sends — the `@atscript/moost-db`
   * write endpoints set it. Default `false`: only `@db.rel.from` / `@db.rel.via`
   * data counts.
   */
  countToLevels?: boolean;
  /**
   * Validated-stage guard: invoked exactly once inside the
   * table's transaction, after defaults + validation and before encryption
   * and nested-relation phases, with the rows the table is about to write.
   * Rows may be enriched in place — they are validated again afterwards. A
   * throw rolls the transaction back and propagates unchanged. Never runs
   * for the nested re-entries a deep write performs on related tables.
   */
  guard?: TDbWriteGuard<Row>;
  /**
   * Post-write check: invoked exactly once per top-level call,
   * inside the table's transaction, AFTER the main write and every
   * nested-relation phase — see {@link TDbWriteCheckContext}. A throw rolls
   * the transaction back (when `ctx.transactional`) and propagates unchanged.
   * Never runs for the nested re-entries a deep write performs on related tables.
   */
  check?: TDbWriteCheck;
  /**
   * `replaceOne` / `bulkReplace` only: the fields (dot-paths) the caller has
   * no say in. A row that carries no value for one keeps the stored value
   * instead of resetting it, and may leave it out even when the type requires
   * it — without reading the row, on every adapter. A value a row does carry
   * is written: drop a client's own before the call.
   *
   * A field inside an object is kept on its own (`info.b`) next to the fields
   * the row sends for that object; an object the row leaves out is kept whole.
   * A field inside a value stored whole — an array, `@db.json`,
   * `@db.encrypted`, a union of objects — keeps that value whole. The primary
   * key, the version column, insert-only fields, the fields every replace
   * stamps (`@db.onUpdate.*`) and relations follow their own rules whatever is
   * listed.
   *
   * An adapter without support ({@link BaseDbAdapter.supportsReplaceKeep})
   * refuses such a replace with `NOT_SUPPORTED`.
   */
  keep?: readonly string[];
}

/**
 * Options of `insertOne` / `insertMany`.
 */
export interface TInsertOptions<Row = Record<string, unknown>> extends TWriteOptions<Row> {
  /**
   * `'error'` (default): a unique / primary-key violation throws `CONFLICT`.
   * `'ignore'`: rows that collide on the primary key or any unique index —
   * with a stored row or an earlier row of the same batch — are skipped and
   * reported by input index. Everything else (validation, NOT NULL, FK, check,
   * guard) still throws and rolls the call back. A row that creates a related
   * parent (`@db.rel.to` nested object) is rejected in this mode.
   */
  onConflict?: "error" | "ignore";
  /**
   * With `onConflict: 'ignore'` inside a caller's transaction: lock the STORED
   * rows the batch collides with until that transaction ends, so the caller
   * can update them next without racing — or deadlocking — a concurrent
   * transaction doing the same. MySQL and PostgreSQL take exclusive row locks
   * (`SELECT … FOR UPDATE`) on those rows only, in key order, before
   * inserting the rest (on MySQL a row that a concurrent writer commits while
   * the call runs keeps the shared lock of its failed INSERT instead); SQLite (database-level write lock), MongoDB and the
   * in-memory adapter need no row locks and ignore it. Outside a caller
   * transaction it is a no-op (the call's own transaction ends on return).
   * Throws `INVALID_QUERY` without `onConflict: 'ignore'`.
   */
  lockConflicts?: boolean;
}

/**
 * Options of `insertOne`: {@link TInsertOptions} plus
 * `returning` — read the stored row back by its primary key in the insert's
 * transaction (`true`: every field, server defaults and stamps included; a
 * field list: those fields) and answer it as `row`. A row skipped by
 * `onConflict: 'ignore'` answers no `row`.
 */
export interface TInsertOneOptions<Row = Record<string, unknown>> extends TInsertOptions<Row> {
  returning?: true | readonly (keyof Row & string)[];
}

/**
 * Context handed to a write {@link TWriteOptions.check} — and
 * through it to `AsDbController.checkWrite()`. Lets a permission layer verify
 * the POST-image of a write with the database's own filter semantics (a
 * row-level "WITH CHECK"): count the written rows that still match a policy
 * filter and throw when one does not.
 */
export interface TDbWriteCheckContext {
  /** The table method the check runs for (`insertOne` → `insert`, …). */
  readonly action: TDbWriteAction;
  /**
   * One exact primary-key filter per row the call wrote (inserted rows by
   * their resulting PK, updated / replaced rows by the PK of the row the
   * write actually targeted), de-duplicated. Rows the write matched nothing
   * for are absent.
   */
  readonly filters: ReadonlyArray<Record<string, unknown>>;
  /**
   * `true` when the check runs inside a real transaction, so a throw rolls
   * the write back. `false` on adapters whose transaction is a pass-through
   * (e.g. a standalone MongoDB) — the write is already durable, so a caller
   * that needs a hard guarantee must validate BEFORE the write instead.
   */
  readonly transactional: boolean;
  /** Counts rows matching `filter` inside the check's transaction. */
  count(filter: Record<string, unknown>): Promise<number>;
}

/** A post-write check — see {@link TWriteOptions.check}. */
export type TDbWriteCheck = (ctx: TDbWriteCheckContext) => void | Promise<void>;

/**
 * Options of `deleteOne`. `isFieldVisible` — see
 * {@link TIdResolveOptions}. `scope` — see
 * {@link TRowResolveOptions}; on `deleteOne` it also restricts the delete
 * itself (an out-of-scope row is not deleted, `{ deletedCount: 0 }`).
 */
export interface TDeleteOptions<Row = Record<string, unknown>> extends TRowResolveOptions {
  /**
   * Validated-stage guard: invoked inside the table's
   * transaction after the id resolved to a filter and before cascade /
   * delete. A throw rolls the transaction back and propagates unchanged.
   */
  guard?: TDbRemoveGuard<Row>;
}

/** Options of `resolveIdFilter` / `identificationsVisibleTo`. */
export interface TIdResolveOptions {
  /**
   * Field-visibility predicate (e.g. a per-request read scope). A unique-index
   * identification with a field that fails it is ignored — the id resolves
   * exactly as if that index did not exist, so a hidden unique key can never
   * answer "a row with this value exists". Primary-key, `preferredId` and
   * `@meta.id` fields always count as visible.
   */
  isFieldVisible?: (path: string) => boolean;
}

/**
 * Options of `resolveRowFilter` (and `deleteOne`) — see {@link TIdResolveOptions}.
 */
export interface TRowResolveOptions extends TIdResolveOptions {
  /**
   * Row scope (e.g. a per-request row-level read overlay). When an id could
   * name several rows (a scalar equal to one row's primary key and another
   * row's unique key), only rows matching `scope` count while the
   * identifications are tried primary key first — so a row outside the scope
   * can never shadow one inside it, and the outcome is exactly what it would
   * be if the out-of-scope row did not exist. It does not filter the result
   * itself: AND the scope onto the returned filter (or guard the write) to
   * exclude an out-of-scope row the id names unambiguously. Empty = no scope.
   */
  scope?: _FilterExpr;
}

// ── Nullable typing (Group C: read-side generics) ─────────────

/**
 * Adds `null` to every optional property of `O`. Optional columns store SQL
 * NULL / Mongo null, and the runtime validator accepts `null` for optional
 * props — so filter shapes (`{ note: null }`, `{ note: { $ne: null } }`) and
 * row shapes must admit it at the type level too. Homomorphic: keys and
 * required properties are unchanged; applying it twice is a no-op.
 */
export type NullableOptional<O> = {
  [K in keyof O]: undefined extends O[K] ? O[K] | null : O[K];
};
