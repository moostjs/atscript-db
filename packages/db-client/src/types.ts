import type { Client } from "./client";
import type { MetaStore } from "./meta-store";
import type {
  FilterExpr,
  SelectExpr,
  UniqueryControls,
  Uniquery,
  AggregateQuery,
  AggregateResult,
  BucketExpr,
  DecimalText,
  BucketUnit,
  CalendarBucketLabel,
  TypedWithRelation,
  ValidGroupBy,
  WeekStart,
} from "@uniqu/core";
import type {
  DbInsert,
  DbPatch,
  DbReadControls,
  DbResponse,
  DbRow,
  TDbInsertResult,
  TDbInsertManyResult,
  TDbInsertIgnoreResult,
  TDbInsertManyIgnoreResult,
  TDbUpdateResult,
  TDbDeleteResult,
  TFieldMeta,
  TMetaResponse,
  TRelationInfo,
  TSearchIndexInfo,
} from "@atscript/db";

// ── Re-export uniqu types for consumer convenience ──────────────────────────

export type {
  FilterExpr,
  SelectExpr,
  UniqueryControls,
  Uniquery,
  AggregateQuery,
  AggregateResult,
  BucketExpr,
  DecimalText,
  BucketUnit,
  CalendarBucketLabel,
  TypedWithRelation,
  ValidGroupBy,
  WeekStart,
};

export type {
  AggregateStage,
  NestedAggregateQuery,
  NestedAggregateResult,
  StageRow,
  ValidAggSort,
  ValidNested,
  // the types `aggregate()`'s signature names (since 0.1.207), for `ClientLike` implementers
  AggregateControls,
  NestedAggregateControls,
  UniqueryInsights,
  // the check the read signatures intersect (since 0.1.213)
  ValidControls,
} from "@uniqu/core";

// ── Re-export CRUD result types from @atscript/db ───────────────────────────

export type {
  TDbInsertResult,
  TDbInsertManyResult,
  TDbInsertIgnoreResult,
  TDbInsertManyIgnoreResult,
  TDbUpdateResult,
  TDbDeleteResult,
};

// ── Write payload aliases (since 0.1.128) ───────────────────────────────────

export type { DbInsert, DbPatch, DbRow };

/**
 * Write payload for `insert()` (since 0.1.168): every key optional, optional
 * columns additionally accept `null` (explicit NULL). A value of the model's
 * interface type fits; on an untyped client any object does.
 */
export type InsertOf<T> = DbInsert<ResponseDataOf<T>>;

/**
 * Write payload for `update()`: every key optional, optional columns
 * additionally accept `null` (explicit NULL). Number fields also take
 * `{ $inc | $dec | $mul: n }`, top-level arrays the array operators
 * (`$insert`, `$remove`, …) and the payload a `$cas` version check (since
 * 0.1.168). A value of the model's interface type fits; on an untyped client
 * any object does.
 */
export type PatchOf<T> = DbPatch<ResponseDataOf<T>>;

/**
 * Write payload for `replace()`: full row; optional columns additionally
 * accept `null`, `$cas` checks the version. On an untyped client any object fits.
 */
export type RowOf<T> = DbRow<ResponseDataOf<T>>;

// ── Client Options ──────────────────────────────────────────────────────────

/** Options for creating a Client instance. */
export interface ClientOptions {
  /**
   * Custom fetch implementation. Defaults to `globalThis.fetch`.
   * Use this to inject auth headers, interceptors, or a custom HTTP client.
   */
  fetch?: typeof globalThis.fetch;

  /**
   * Default headers to include with every request.
   * Can be a static object or an async factory (e.g. for refreshing auth tokens).
   */
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);

  /**
   * Base URL prefix. Prepended to the client path for full URL construction.
   * @example "https://api.example.com"
   */
  baseUrl?: string;

  /**
   * Override for `processor: 'navigate'` action dispatch. When `Client.action()`
   * resolves a navigate action, this hook is invoked with the interpolated
   * URL. Default behaviour (browser only) calls `window.location.assign(url)`.
   *
   * Provide a custom navigator to integrate with a SPA router:
   * ```typescript
   * new Client('/api/users', { navigate: (url) => router.push(url) })
   * ```
   */
  navigate?: (url: string) => void | Promise<void>;

  /**
   * Tolerate unknown properties in write payloads during client preflight
   * validation. Enable when the served `/meta` type is a projection of the
   * full server-side type (e.g. an ARBAC read overlay strips write-only
   * fields) — the server stays authoritative. Off by default: strict
   * preflight catches typos.
   */
  lenientWrites?: boolean;

  /**
   * Where `meta()` keeps revalidatable `/meta` bodies (since 0.1.153).
   * Defaults to one store shared by every client in the page, so clients for
   * the same controller — or for one parametric controller under different
   * route params — revalidate with `If-None-Match` and reuse the body on a
   * `304`. Pass your own `new MetaStore()` to isolate a group of clients, or
   * `false` to always download `/meta`.
   */
  metaStore?: MetaStore | false;

  /**
   * Key under which `metaStore` remembers this client's ETags (since
   * 0.1.153). Defaults to the `/meta` URL. Give clients of a parametric
   * mount one shared key (e.g. the route template
   * `"/api/tenant/:tenantId/todos"`) so a new route param revalidates against
   * the body already loaded for another one.
   */
  metaKey?: string;

  /**
   * The locale to ask the server for (since 0.1.170): sent as
   * `Accept-Language` on every request (unless `headers` carries one), so a
   * server with a translator answers in that language — `/meta` texts, error
   * messages and the templates (`/meta` `type.$i18n`) the preflight
   * validator translates its errors with. A function is read per request.
   *
   * The cached `/meta`, the validator built from it and the loaded action
   * forms belong to the locale they were loaded in: after a switch, the next
   * call loads them again (revalidated through `metaStore`, which keeps one
   * entry per locale — a switch back costs a `304`). Already-held results
   * stay as they are: re-read them (in a UI, remount on a locale change).
   */
  locale?: string | (() => string | undefined);
}

// ── Meta Response Types ─────────────────────────────────────────────────────
// Re-exported from @atscript/db — the core owns the `GET /meta` contract so
// the server controller and this client validator stay in lockstep.

/** Search index metadata from the server. */
export type SearchIndexInfo = TSearchIndexInfo;

/** Relation summary in meta response. */
export type RelationInfo = TRelationInfo;

/** Per-field capability flags. */
export type FieldMeta = TFieldMeta;

/** Enhanced meta response from the server (`GET /meta`). */
export type MetaResponse = TMetaResponse;

// ── Paginated Response ──────────────────────────────────────────────────────

/** Paginated response shape from `GET /pages`. */
export interface PageResult<T> {
  data: T[];
  page: number;
  itemsPerPage: number;
  pages: number;
  count: number;
}

/**
 * Per-call options of the `Client` read / write methods (since 0.1.165).
 * A `ClientLike` implementation with options of its own extends this
 * interface and passes it as the third type parameter (since 0.1.199).
 */
export interface TClientCallOptions {
  /**
   * Cancels the request. An aborted request rejects with a `TransportError`
   * whose `aborted` is `true` (the `AbortError` is its `cause`).
   */
  signal?: AbortSignal;
}

/** One entry of a server error's `errors` list. */
export interface ServerErrorEntry {
  path: string;
  message: string;
  /** Machine-readable reason (`UNIQUE`, `FK_MISSING`, `FK_RESTRICT`, …). @since 0.1.165 */
  code?: string;
  /** Values the message names, for translating it. @since 0.1.165 */
  params?: Record<string, unknown>;
  details?: unknown[];
}

/**
 * Server error response shape (matches moost-db error transform). Open to
 * extra fields (since 0.1.165): a handler's own error body (`quota`, `tier`,
 * …) reads without a cast — type it with `ClientError<B>`.
 */
export interface ServerError {
  message: string;
  statusCode: number;
  /**
   * The `DbError` code (`CONFLICT`, `FK_VIOLATION`, …), moost-db's own
   * (`UNKNOWN_FIELD`, `INVALID_QUERY`, `VERSION_MISMATCH`, … — every 400 /
   * 403 / 409 is coded since 0.1.175) or a handler's own. @since 0.1.165
   */
  code?: string;
  /** Values the top-level message names, for translating it. @since 0.1.175 */
  params?: Record<string, unknown>;
  errors?: ServerErrorEntry[];
  [key: string]: unknown;
}

// ── Type Helpers ────────────────────────────────────────────────────────────

/**
 * Minimal brand shape every `Client<T>` generic must satisfy. All fields are
 * optional — plain interfaces and `Record<string, unknown>` satisfy this
 * constraint, so `new Client('/path')` (no generic) keeps working with
 * `unknown` / `Record<string, unknown>` fallbacks. Atscript-generated types
 * fill these brand fields and unlock per-method inference.
 */
export type AtscriptClientShape = {
  __pk?: unknown;
  __ownProps?: Record<string, unknown>;
  __navProps?: Record<string, unknown>;
  type?: { __dataType?: unknown };
};

/** Extract the data type from an Atscript annotated type `T`. */
export type DataOf<T> = T extends { type: { __dataType?: infer D } }
  ? unknown extends D
    ? T extends new (...a: any[]) => infer I
      ? I
      : Record<string, unknown>
    : D & Record<string, unknown>
  : Record<string, unknown>;

/**
 * The row type a read answers with: {@link DataOf} without its
 * `Record<string, unknown>` widening, which would make `DbResponse`'s
 * `Omit` collapse every field to `unknown` (since 0.1.165).
 */
export type ResponseDataOf<T> = T extends { type: { __dataType?: infer D } }
  ? unknown extends D
    ? T extends new (...a: any[]) => infer I
      ? I
      : Record<string, unknown>
    : D
  : Record<string, unknown>;

/**
 * `X` without the keys `K`, its literal keys kept: `Omit` over a type with an
 * index signature (`UniqueryControls`' `$`-keyword pass-through) keeps only
 * the signature, which erased `$sort` / `$with` / `$limit`.
 */
type OmitKeys<X, K extends PropertyKey> = { [P in keyof X as P extends K ? never : P]: X[P] };

/**
 * The controls of a read over `T` — `query()`, `pages()`, `one()`, the geo
 * reads (since 0.1.205; before: `DecoratedControls`): `$select`, `$sort`,
 * `$with`, … typed by `T`'s fields (a view's `@db.compute.host` fields are
 * among them: selectable, never filtered or sorted — the server answers 400),
 * and the search keywords. A typed client's controls are closed (since
 * 0.1.213): a misspelled keyword fails to compile; an untyped client's pass
 * any `$`-keyword through. The keywords the server's reads take too (`$rank`,
 * `$threshold`, …) are `@atscript/db`'s `DbReadControls`; the HTTP ones below.
 */
export type ReadControls<T> = OmitKeys<DbReadControls<OwnOf<T>, NavOf<T>>, "$with"> & {
  /** Relations to load; a readonly list (`as const`) too. */
  $with?: readonly TypedWithRelation<NavOf<T>>[];
  /** Text search term; with `$vector`, the text a vector search embeds. */
  $search?: string;
  /** The search index `$search` uses (the geo reads: the geo index). */
  $index?: string;
  /** Vector search: the `@db.search.vector` field to search by (with `$search`). */
  $vector?: string;
  /** `true` — each row carries `$actions` / `$disabledReasons`. */
  $actions?: boolean;
};

/** A read query over `T` — {@link ReadControls} for the controls. Since 0.1.205. */
export type ReadQuery<T> = Omit<Uniquery<OwnOf<T>, NavOf<T>>, "controls"> & {
  controls?: ReadControls<T>;
};

/** Extract own (non-nav) properties from an Atscript annotated type. */
export type OwnOf<T> = T extends { __ownProps: infer O } ? O : DataOf<T>;

/** Extract nav properties from an Atscript annotated type. */
export type NavOf<T> = T extends {
  __navProps: infer N extends Record<string, unknown>;
}
  ? N
  : Record<string, never>;

/** Extract primary key type from an Atscript annotated type. */
export type IdOf<T> = T extends { __pk: infer PK } ? PK : unknown;

/**
 * The write model of `T`: a `@db.view.writable` view's table (the type-only
 * `static __write` the atscript 0.2.30+ d.ts declares on such a view), else `T`
 * itself. `Client` / `ClientLike` default their `W` to it (since 0.1.207).
 */
export type WriteOf<T> = T extends { __write: infer W extends AtscriptClientShape } ? W : T;

/**
 * Narrow a read-method response type by the literal `$with` array in the
 * query, mirroring the backend's `DbResponse<Data, Nav, Q>` algebra. Nav
 * properties are stripped by default and re-added only for relations the
 * caller listed in `$with`. When `T` carries no nav-prop brand, `DbResponse`
 * short-circuits to the data type. `$actions` / `$disabledReasons` are always
 * optional — the server emits them only when the request set `?$actions=true`.
 */
export type ClientResponse<T, Q> = DbResponse<ResponseDataOf<T>, NavOf<T>, Q> & {
  /**
   * Server-evaluated per-row availability for `'row'` and `'rows'`-level
   * actions. Each entry is the `name` of an action that is NOT disabled for
   * this row.
   */
  $actions?: string[];
  /**
   * Action name → human-readable reason, for actions disabled on this row
   * whose `disabled` predicate returned a reason string. Present only on
   * rows with at least one such reason; keys never appear in `$actions`.
   *
   * @since 0.1.141
   */
  $disabledReasons?: Record<string, string>;
};

// ── Query targets (since 0.1.147) ───────────────────────────────────────────

/**
 * "Every row matching this query" — the target of
 * `Client.actionOnQuery()` / `countActionTarget()`, for a `'rows'` action
 * whose `/meta` entry carries `queryTarget`. The same filter / search /
 * index the user's `/query` used; the server resolves it under the caller's
 * read scope and the action's own gate.
 *
 * @since 0.1.147
 */
export interface TDbQueryTarget<T = AtscriptClientShape> {
  filter?: Uniquery<OwnOf<T>, NavOf<T>>["filter"];
  /** `$search` term. */
  search?: string;
  /** `$index` — the search index `search` uses. */
  index?: string;
  /** Identifiers to leave out (any identification of the controller the request goes to). */
  exclude?: Record<string, unknown>[];
  /** Fail with 409 `TARGET_CHANGED` when the target no longer matches exactly this many rows. */
  expectCount?: number;
  /** Client-side cap (never above the action's `queryTarget.maxRows`). */
  maxRows?: number;
}

/**
 * The public surface of `Client`: what atscript-ui and applications call. Any object with these
 * members stands in for a `Client`; it need not extend the class. Every member is required.
 * An implementation that cannot perform an operation rejects with a `ClientError` of status 400
 * and `body.code: "NOT_SUPPORTED"`, as moost-db answers, and leaves the operation out of its
 * `/meta` (`crud`, `actions`, `aggregateFns`, `geoSearchable`). A read-only implementation needs
 * working `meta`, `query`, `pages`, `one`, `count`, `getValidator`
 * (`createClientValidator(await this.meta())`), `invalidateMeta`, `metaEtag` (may return
 * `undefined`) and `metaStore` (may be `undefined`); answers "none" from `availableActions`,
 * `getActionForm` (`null`) and `getActionFormTexts` (`undefined`); and rejects the rest.
 *
 * `W` (since 0.1.205; before: the display-only fields `D`) is the write model: `insert`,
 * `update`, `replace` and `remove` are typed by it, every read by `T`. Defaults to
 * `WriteOf<T>` (since 0.1.207; before: `T`): a `@db.view.writable` view's table, else `T` —
 * `ClientLike<typeof TicketRow>` reads through the view and writes `Ticket`.
 *
 * `O` (since 0.1.199) is the per-call options the read / write methods take: an implementation
 * with options of its own declares them as `O`, an interface extending {@link TClientCallOptions}
 * (`ClientLike<T, T, MyCallOptions>`), instead of augmenting `TClientCallOptions` — which would
 * let a plain `Client` accept them too and ignore them. `Client` itself reads only `signal`
 * (and `insert`'s `onConflict` / `returning`).
 * @since 0.1.196
 */
export type ClientLike<
  T extends AtscriptClientShape = AtscriptClientShape,
  W extends AtscriptClientShape = WriteOf<T>,
  O extends TClientCallOptions = TClientCallOptions,
> = Pick<Client<T, W, O>, keyof Client<T, W, O>>;
