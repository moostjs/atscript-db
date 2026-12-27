import { nestDottedWith } from "../shared/with-nesting";
import {
  isAnnotatedType,
  normalizeForType,
  typeHasNormalizers,
  type FlatOf,
  type PrimaryKeyOf,
  type OwnPropsOf,
  type NavPropsOf,
  type TAtscriptAnnotatedType,
  type TAtscriptDataType,
  type TAtscriptTypeObject,
  type TMetadataMap,
  type Validator,
  type TValidatorOptions,
} from "@atscript/typescript/utils";

import type {
  AggregateFn,
  AggregateQuery,
  BucketUnit,
  ComparisonOp,
  FilterExpr,
  NestedAggregateQuery,
  ResolvedRowOrderKey,
  UniqueryControls,
  UniqueryInsights,
  Uniquery,
  ValidControls,
  WithRelation,
} from "@uniqu/core";
import { isAggregateExpr, isAggregateOfExpr, isBucketExpr, resolveAlias } from "@uniqu/core";

import type { BaseDbAdapter } from "../base-adapter";
import { DbError, invalidQuery, notSupported, spaceClosedError } from "../db-error";
import { DB_ERROR_MESSAGES } from "../db-error-messages";
import type { TGenericLogger } from "../logger";
import { NoopLogger } from "../logger";
import type {
  DbReadControls,
  DbReadQuery,
  FilterFields,
  DbRowControls,
  DbRowKey,
  DbSnippetRow,
  NullableOptional,
  TDbDefaultValue,
  TDbFieldMeta,
  TDbForeignKey,
  TDbIndex,
  TDbRelation,
  TDerivedColumn,
  TIdDescriptor,
  TIdentification,
  TDbLockWait,
  TDbReadLock,
  TIdResolveOptions,
  TReadLockOptions,
  TRowResolveOptions,
  TResolvedSnippet,
  TSearchIndexInfo,
  TTableResolver,
  TWriteTableResolver,
} from "../types";
import { aliasKinds, fieldKind, isFirstLast, type TAliasKind } from "../query/aggregate-fns";
import type {
  AggregateControlsCheck,
  AggregateOwn,
  AggregateRows,
  DbAggregateControls,
} from "../query/aggregate-types";
import { TableMetadata } from "./table-metadata";
import {
  type FieldMappingStrategy,
  type TReadControls,
  DocumentFieldMapper,
  coerceAliasValues,
} from "../strategies/field-mapping";
import { RelationalFieldMapper } from "../strategies/relational-field-mapper";
import {
  type TRelationLoaderHost,
  ensureSelectIncludesFields,
  excludedJoinKeys,
  loadPlannedRelations,
  loadRelationsImpl,
} from "../rel/relation-loader";
import {
  type TInReadNode,
  type TInReadPlan,
  type TWithPlanEntry,
  type TWithPlanHost,
  attachRelations,
  detachRelations,
  planWith,
  relationCapabilityProblem,
  resolveWithInRead,
} from "../rel/with-plan";
import {
  findFKEntryForRelation,
  findFKForRelation,
  findRemoteFK,
  tableNameOf,
  resolveRelationTargetTable,
} from "../rel/relation-helpers";
import type { DbEncryption } from "../encryption";
import {
  assertGeoPoint,
  guardAggregate,
  guardNestedOuter,
  guardFilter,
  guardPath,
  guardPaths,
  groupSourceVerdict,
  guardQuery,
  isStrictTable,
} from "../query/query-guards";
import { parseSnippet, snippetParts } from "../shared/snippet";
import { findSearchIndex } from "../shared/search-term";
import {
  createRelationFilterHost,
  type TRelationFilterOwner,
  type TRelGuardState,
} from "../query/relation-filter";
import { resolveComputedSelect, type TComputedSelect } from "../query/buckets";
import { planHostSelect } from "../query/host-select";
import {
  checkAggregateControls,
  checkOuterBucketSources,
  innerAggregateQuery,
  innerColumnSources,
  metaIsNumericField,
  resolveNestedOrThrow,
} from "../query/nested-aggregate";
import { aggregateColumns, isExclusionProjection } from "../query/uniqu-select";
import { computedAliases } from "../query/aggregate-expr";
import { NullsSource } from "../query/nulls";
import { geoIndexNotFoundMessage, searchIndexNotFound } from "../shared/index-messages";
import { canonicalLong } from "../shared/exact";
import { deletePath, isEmptyObject, isPlainObject, selfOrAncestor } from "../shared/object";
import { rowMatchesKey } from "../shared/keys";
import type { OwnerOf } from "../owner-types";
import type { TDbTimeSeries } from "../shared/time-series";
import { storedValuesFilter } from "../query/normalize-filter";
import { unionValueMembers } from "../shared/union-shape";
import { acceptsFilterValue } from "../query/filter-values";
import { guardAdapter, type TStoredOwner } from "./owner-guard";
import {
  namedOwner,
  ownedFields,
  ownerError,
  ownerFor,
  ownershipOf,
  type TOwnedField,
  type TOwnership,
  type TRowOwner,
} from "./ownership";

/** A read translated for the adapter, with what finishing its rows needs — see `_translateRead`. */
interface TReadPlan {
  translated: ReturnType<FieldMappingStrategy["translateQuery"]>;
  /** The controls the rows were read with (`$select` widened by join keys). */
  controls: TReadControls | undefined;
  withRelations?: WithRelation[];
  /** The generic loader's plan of the `$with` level (no native, no in-read relations). */
  withPlan?: TWithPlanEntry[];
  /** In-read adapter: how the relation values in its rows become logical rows. */
  inRead?: TInReadNode[];
  /** Join keys the `$select` leaves out, read for a relation all the same — stripped after loading. */
  widened: string[];
}

/**
 * Extracts nav prop names from a query's `$with` array — mutable or readonly
 * (`as const`), object entries or the string shorthand.
 * Returns `never` when `$with` is absent → all nav props stripped from response.
 */
type ExtractWith<Q> = Q extends { controls: { $with: ReadonlyArray<infer E> } }
  ? E extends { name: infer N extends string }
    ? TopName<N>
    : E extends string
      ? TopName<E>
      : never
  : never;

/** The top-level name of a `$select` / `$with` path: `"address.city"` → `"address"`. */
type TopName<S extends string> = S extends `${infer H}.${string}` ? H : S;

/**
 * The top-level field names a literal `$select` array of `Q` keeps;
 * `never` (no narrowing) for no `$select`, the object form, an empty
 * array or a non-literal one (`string[]`).
 */
type SelectNames<Q> = Q extends { controls: { $select: ReadonlyArray<infer E> } }
  ? string extends Extract<E, string>
    ? never
    : TopName<Extract<E, string>>
  : never;

/**
 * The row `R` narrowed to the fields a literal `$select` of `Q` keeps, plus its
 * `$with` relations. An untyped row (`unknown` / `any`) stays as it is.
 */
type BySelect<R, Q> = [SelectNames<Q>] extends [never]
  ? R
  : unknown extends R
    ? R
    : Pick<R, (SelectNames<Q> | ExtractWith<Q>) & keyof R>;

/**
 * Computes the response type for a query:
 * - Strips all nav props from the base DataType
 * - Adds back only the nav props requested via `$with`
 * - Keeps only the fields a literal `$select` array names (a
 *   dotted path keeps its top-level field whole)
 *
 * When no `$with` is provided, result is `Omit<DataType, keyof NavType>`.
 * When `$with: [{ name: 'author' }]`, result includes `author` from DataType.
 * When `$select: ['id', 'name']`, result is `Pick<…, 'id' | 'name'>` — the
 * object form (`{ a: 1 }` / `{ a: 0 }`), an empty or a non-literal array keep
 * every field.
 * When the query type is not a literal (e.g. a variable typed as `Uniquery`),
 * falls back to `DataType` (all nav props optional, as declared).
 */
export type DbResponse<Data, Nav, Q> = BySelect<
  [keyof Nav] extends [never]
    ? Data
    : // `NavPropsOf<T>` falls back to `Record<string, never>` for tables without
      // any declared nav props. Its `keyof` is `string`, which would cause
      // `Omit<Data, string>` to strip every field. Detect that index-signature-only
      // shape and treat it as "no nav props".
      string extends keyof Nav
      ? Data
      : Omit<Data, keyof Nav & string> & Pick<Data, ExtractWith<Q> & keyof Data & string>,
  Q
>;

/**
 * Resolves the design type from an annotated type.
 * Encapsulates the `kind === ''` check and fallback logic that
 * otherwise trips up every adapter author.
 *
 * For union types (e.g., from flattened `{...} | {...}` objects):
 * - `null` / `undefined` members are left out: `T | null`
 *   resolves to the design type of `T`
 * - If all other members resolve to the same type → returns that type (strong type)
 * - If members disagree → returns `'union'` (out of scope for type management)
 */
export function resolveDesignType(fieldType: TAtscriptAnnotatedType): string {
  if (fieldType.type.kind === "") {
    return (fieldType.type as any).designType ?? "string";
  }
  if (fieldType.type.kind === "object") {
    return "object";
  }
  if (fieldType.type.kind === "array") {
    return "array";
  }
  if (fieldType.type.kind === "union") {
    const { members } = unionValueMembers(fieldType);
    if (members.length > 0) {
      const resolved = members.map((item) => resolveDesignType(item));
      if (resolved.every((type) => type === resolved[0])) {
        return resolved[0];
      }
    }
    return "union";
  }
  return "string";
}

/**
 * The JS value of a `@db.default` literal (the `value` of a
 * `{ kind: "value" }` default) for a field of `designType`: the text itself
 * for a `string`, `decimal` or `long` field (a decimal and a long are strings
 * at runtime — `JSON.parse` would round a long beyond 2^53),
 * otherwise the literal parsed as JSON (`"0"` → `0`, `"true"` → `true`,
 * `"[]"` → `[]`). A literal that is not valid JSON is returned as is, so the
 * validator reports it against the field.
 */
export function parseDefaultLiteral(designType: string, literal: string): unknown {
  if (designType === "string" || designType === "decimal" || designType === "long") return literal;
  try {
    return JSON.parse(literal) as unknown;
  } catch {
    return literal;
  }
}

/**
 * A `@db.default` literal with the `@normalize.*` of a field of `fieldType`
 * applied, in the same text form (see {@link parseDefaultLiteral}). A literal
 * the normalizers do not change comes back as written, so its schema hash
 * stays the same.
 */
function normalizeDefaultLiteral(fieldType: TAtscriptAnnotatedType, literal: string): string {
  if (!typeHasNormalizers(fieldType)) return literal;
  const parsed = parseDefaultLiteral(resolveDesignType(fieldType), literal);
  const normalized = normalizeForType(fieldType, parsed);
  // the text itself: a string / decimal field's literal, or a literal that is
  // not JSON (the validator reports it against the field)
  if (parsed === literal) return typeof normalized === "string" ? normalized : literal;
  const text = JSON.stringify(normalized);
  return text === JSON.stringify(parsed) ? literal : text;
}

/**
 * Resolves `@db.default.*` annotations from a metadata map into a {@link TDbDefaultValue}.
 * Used both during normal field descriptor construction and for FK target field resolution.
 *
 * With `fieldType`, a value default is the one a write stores: the field's
 * `@normalize.*` applied to the literal (`@db.default 'NEW'` under
 * `@normalize.lowercase` → `"new"`), so the DDL `DEFAULT`, the Mongo
 * backfill of a new field and the SDK's filled default are one value.
 */
export function resolveDefaultFromMetadata(
  metadata: TMetadataMap<any>,
  fieldType?: TAtscriptAnnotatedType,
): TDbDefaultValue | undefined {
  const defaultValue = metadata.get("db.default") as string | number | boolean | undefined;
  if (defaultValue !== undefined) {
    // `@db.default 0` / `true` arrive typed; the descriptor keeps the one
    // literal form `@db.default "0"` / `"true"` always had (strings as-is,
    // others JSON), so both spellings give the same DDL and schema hash.
    const value = typeof defaultValue === "string" ? defaultValue : JSON.stringify(defaultValue);
    return { kind: "value", value: fieldType ? normalizeDefaultLiteral(fieldType, value) : value };
  }
  if (metadata.has("db.default.increment")) {
    const startValue = metadata.get("db.default.increment");
    return {
      kind: "fn",
      fn: "increment",
      start: typeof startValue === "number" ? startValue : undefined,
    };
  }
  if (metadata.has("db.default.uuid")) {
    return { kind: "fn", fn: "uuid" };
  }
  if (metadata.has("db.default.now")) {
    return { kind: "fn", fn: "now" };
  }
  if (metadata.has("db.default.store")) {
    return { kind: "fn", fn: "store" };
  }
  return undefined;
}

const LOCK_WAITS: ReadonlySet<TDbLockWait> = new Set<TDbLockWait>([
  "block",
  "nowait",
  "skipLocked",
]);

/** A text search's rows with each adapter excerpt (`$snippet`) turned into its parts. */
function withSnippetParts(
  rows: Array<Record<string, unknown>>,
  read: TReadPlan,
): Array<Record<string, unknown>> {
  if (read.translated.controls?.$snippet) {
    for (const row of rows) row.$snippet = snippetParts(row.$snippet);
  }
  return rows;
}

/** A plain row read — not grouped, aggregated or `$count`. */
function isRowRead(controls: UniqueryControls | undefined): boolean {
  if (!controls) return true;
  if (controls.$count) return false;
  if (Array.isArray(controls.$groupBy) && controls.$groupBy.length > 0) return false;
  const select = controls.$select;
  return !(
    Array.isArray(select) && select.some((item) => isAggregateExpr(item) || isAggregateOfExpr(item))
  );
}

/**
 * `query` with `$groupBy` defaulted to `[]` — an aggregate without one is the
 * ungrouped query (one group), as `$groupBy: []` documents it — and a grouped
 * query without `$select` (absent or `[]`) selecting its group keys (one row
 * per distinct key combination). A two-level query's outer level defaults the
 * same way.
 * @throws DbError `INVALID_QUERY` when `$groupBy` or `$select` is present but not an array.
 */
function withGroupBy<Q extends AggregateQuery | NestedAggregateQuery>(query: Q): Q {
  const controls = (query.controls ?? {}) as { $groupBy?: unknown; $select?: unknown };
  const { $groupBy: groupBy, $select: select } = controls;
  if (select != null && !Array.isArray(select)) {
    throw invalidQuery(
      "$select",
      "An aggregate lists what it selects — a field map is not supported",
    );
  }
  if (groupBy == null) return { ...query, controls: { ...controls, $groupBy: [] } } as Q;
  if (!Array.isArray(groupBy)) {
    throw invalidQuery("$groupBy", "$groupBy must be an array of field names");
  }
  if (groupBy.length === 0 || (select && select.length > 0)) return query;
  return { ...query, controls: { ...controls, $select: [...groupBy] } } as Q;
}

/** Refuses an aggregate that selects nothing (`$count` answers a number, not rows). */
function requireSelection(controls: object): void {
  const { $select, $count } = controls as { $select?: readonly unknown[]; $count?: unknown };
  if ($select?.length || $count) return;
  throw invalidQuery("$select", "An aggregate selects at least one field or function");
}

/** Whether `query` is a two-level aggregate (`controls.$from`). */
function isNestedAggregate(
  query: AggregateQuery | NestedAggregateQuery,
): query is NestedAggregateQuery {
  return query.controls.$from !== undefined;
}

/**
 * Refuses `$rank: false` on a read whose order IS its result —
 * `ordered` names it (`"vectorSearch results are similarity-ordered"`).
 */
function refuseUnranked(controls: object | undefined, ordered: string): void {
  if ((controls as { $rank?: unknown } | undefined)?.$rank === false) {
    throw invalidQuery("$rank", `${ordered} — $rank: false applies to text search only`);
  }
}

/**
 * The inner level of a two-level aggregate with every plain `$groupBy` key
 * listed in its `$select` (after validation): each is an inner column the
 * outer level may read, whether the request selected it or not.
 */
function withInnerKeys(query: AggregateQuery): AggregateQuery {
  const { $groupBy, $select } = query.controls;
  const select = ($select ?? []) as unknown[];
  const listed = new Set(select.filter((item): item is string => typeof item === "string"));
  const bucketAliases = new Set(
    select.filter((item) => isBucketExpr(item)).map((item) => resolveAlias(item as never)),
  );
  const keys = $groupBy.filter((key) => !listed.has(key) && !bucketAliases.has(key));
  if (keys.length === 0) return query;
  return {
    ...query,
    controls: { ...query.controls, $select: [...keys, ...select] as typeof $select },
  };
}

/**
 * An id part (`raw`: what a URL or a caller sends) as its key field `field`
 * compares it, or `undefined` when it cannot be a value of the field — the
 * identification then matches no row, on every adapter, without a read.
 *
 * The type of the field's column decides (`T | null` is a
 * `T`, number literals a number — `resolveDesignType`):
 *
 * - a number takes what a filter on the field takes ({@link acceptsFilterValue}):
 *   numeric text (`'5'`, `'-1.5'`; no hex, no `Infinity`), kept as the text
 *   (the adapter's `prepareId` converts it); an integer field (`number.int`
 *   and its sizes, `number.timestamp`, `@expect.int`, `@db.default.increment`
 *   / `@db.default.now`) whole numbers only (`'1.5'` is none);
 * - a `long` its canonical integer text (`canonicalLong`: integer text or a
 *   safe-integer number);
 * - a boolean exactly `true` / `false`;
 * - an object or array an object;
 * - anything else text, with the field's `@normalize.*` applied (like a
 *   filter's equality).
 */
function keyPartValue(
  meta: TableMetadata,
  field: string,
  fieldType: TAtscriptAnnotatedType,
  raw: unknown,
): unknown {
  switch (resolveDesignType(fieldType)) {
    case "number": {
      const fd = meta.descriptorByPath.get(field);
      const numeric = typeof raw === "number" || typeof raw === "string";
      return numeric && fd && acceptsFilterValue(meta, fd, raw) ? raw : undefined;
    }
    case "long": {
      return canonicalLong(raw);
    }
    case "boolean": {
      const value = raw === "true" ? true : raw === "false" ? false : raw;
      return typeof value === "boolean" ? value : undefined;
    }
    case "object":
    case "array": {
      return typeof raw === "object" && raw !== null ? raw : undefined;
    }
    default: {
      const text = objectIdText(raw);
      return typeof text === "string" ? normalizeForType(fieldType, text) : undefined;
    }
  }
}

/** An `ObjectId` as its hex text, which names the same document; any other value as it is. */
function objectIdText(value: unknown): unknown {
  const { toHexString } = Object(value) as { toHexString?: unknown };
  return typeof toHexString === "function" ? toHexString.call(value) : value;
}

/**
 * What reads or writes rows of the table — refused, before anything else is
 * looked at, on a table with an owner that nobody named. A spec checks that
 * every public method of the table classes is here or known to touch no row.
 * @internal
 */
export const ROW_METHODS = [
  "findOne",
  "findMany",
  "findManyWithCount",
  "findById",
  "findOneByRow",
  "resolveRowFilter",
  "count",
  "aggregate",
  "search",
  "searchWithCount",
  "vectorSearch",
  "vectorSearchWithCount",
  "geoSearch",
  "geoSearchWithCount",
  "loadRelations",
  "insertOne",
  "insertMany",
  "replaceOne",
  "bulkReplace",
  "replaceMany",
  "updateOne",
  "bulkUpdate",
  "updateMany",
  "touchMany",
  "deleteOne",
  "deleteMany",
  "validateRows",
  "preValidateItems",
  "_preflightNested",
  "_findManyForRelation",
  "_checkForRelation",
  "_loadRelationsByReads",
] as const;

/** {@link ROW_METHODS} other tables and their adapters read this one through, which answer at once. */
const RELATED_ROW_METHODS = [
  "_translateForAdapter",
  "_planRelationRead",
  "_resolveWithInRead",
  "_guardRelationOperand",
  "_resolveRelationOperand",
] as const;

function fieldList(names: readonly string[]): string {
  return names.map((name) => `"${name}"`).join(", ");
}

/** A related table as the rows of `owner` lead to it. */
function withOwner(table: unknown, owner: TRowOwner | "all"): unknown {
  if (!table) return table;
  const readable = table as Partial<Pick<AtscriptDbReadable, "_withOwner">>;
  if (typeof readable._withOwner === "function") return readable._withOwner(owner);
  throw ownerError(
    "OWNER_MISSING",
    "A related table does not come from a DbSpace: it cannot be bound to an owner",
  );
}

/**
 * A typed read's query `Q` with each control a keyword of {@link DbReadControls}: a
 * misspelled one fails to compile, beside valid ones too.
 */
type DbReadArg<Own, Nav extends Record<string, unknown>, Q> = Q &
  ValidControls<DbReadControls<Own, Nav>, Q>;

/**
 * Shared read-only database abstraction driven by Atscript annotations.
 *
 * Contains all field metadata computation, read operations, query translation,
 * relation loading, and result reconstruction. Extended by both
 * {@link AtscriptDbTable} (adds write operations) and {@link AtscriptDbView}
 * (adds view plan/DDL).
 */
export class AtscriptDbReadable<
  T extends TAtscriptAnnotatedType = TAtscriptAnnotatedType,
  DataType = TAtscriptDataType<T>,
  // Optional columns read back / filter as `null` too.
  _FlatType = NullableOptional<FlatOf<T>>,
  A extends BaseDbAdapter = BaseDbAdapter,
  IdType = PrimaryKeyOf<T>,
  OwnProps = NullableOptional<OwnPropsOf<T>>,
  NavType extends Record<string, unknown> = NavPropsOf<T>,
> {
  /** Resolved table/collection/view name. */
  public readonly tableName: string;

  /** Database schema/namespace from `@db.schema` (if set). */
  public readonly schema: string | undefined;

  /** Sync method from `@db.sync.method` ('drop' | 'recreate' | undefined). */
  protected readonly _syncMethod: "drop" | "recreate" | undefined;

  /** Previous table/view name from `@db.table.renamed` or `@db.view.renamed`. */
  public readonly renamedFrom: string | undefined;

  // ── Metadata ─────────────────────────────────────────────────────────────

  /** Computed metadata for this table/view. Built lazily on first access. */
  protected readonly _meta: TableMetadata;

  /** Strategy for mapping between logical field shapes and physical storage. */
  protected readonly _fieldMapper: FieldMappingStrategy;

  protected _writeTableResolver?: TWriteTableResolver;

  /** Encryption service for `@db.encrypted` fields — set by `DbSpace` from its options. */
  protected _encryption?: DbEncryption;

  private _metaIdPhysical: string | null | undefined;

  constructor(
    protected readonly _type: T,
    protected readonly adapter: A,
    protected readonly logger: TGenericLogger = NoopLogger,
    protected readonly _tableResolver?: TTableResolver,
  ) {
    if (!isAnnotatedType(_type)) {
      throw new Error("Atscript Annotated Type expected");
    }
    if (_type.type.kind !== "object") {
      throw new Error("Database type must be an object type");
    }

    this.tableName = adapter.getAdapterTableName?.(_type) || tableNameOf(_type);
    if (!this.tableName) {
      throw new Error("@db.table or @db.view annotation expected");
    }

    this.schema = _type.metadata.get("db.schema") as string | undefined;
    this._syncMethod = _type.metadata.get("db.sync.method") as "drop" | "recreate" | undefined;
    this.renamedFrom =
      (_type.metadata.get("db.table.renamed") as string | undefined) ??
      (_type.metadata.get("db.view.renamed") as string | undefined);

    this._meta = new TableMetadata(adapter.supportsNestedObjects());
    this._fieldMapper = adapter.supportsNestedObjects()
      ? new DocumentFieldMapper()
      : new RelationalFieldMapper();

    // Establish bidirectional relationship
    adapter.registerReadable(this, logger);

    this._ownership = ownershipOf(_type);
    if (this._ownership) this._refuseRows(this._noOwnerMessage());
  }

  // ── The owner of a row (`@db.table.ownedBy`) ──────────────────────────────
  //
  // Three kinds of objects over one table:
  //
  // - the table itself (`DbSpace.getTable`, `new AtscriptDbTable`): it
  //   describes the table; of one with an owner it refuses every row;
  // - `of(owner)`: every row it reads or writes belongs to the owner;
  // - `ofAll()`: the rows of every owner.
  //
  // The last two are made from the first ({@link _derive}) and differ in the
  // adapter they hold (`guardAdapter`) and in what a related table is to them:
  // bound to the same owner, or the rows of all.

  /** Whose rows this type holds; `undefined`: it has nothing to do with owners. */
  protected readonly _ownership: TOwnership | undefined;
  /** The adapter behind the guard that {@link adapter} is on a table with an owner. */
  private _guarded?: A;
  /** The table itself, on an object `of()` / `ofAll()` made. */
  protected _origin?: this;
  /** Whose rows an object made by {@link _derive} — and every table it leads to — works on. */
  protected _rowsOf?: TRowOwner | "all";
  /** On a table bound to an owner: its fields, with the value each row holds. */
  protected _owned?: readonly TOwnedField[];
  private _allRows?: this;

  /**
   * What is computed once per table: one object, that the objects of `of()`
   * — one per request — take over ({@link _derive}).
   */
  private readonly _once: {
    encryptedPaths?: Array<{ path: string; segments: string[]; leaf: string }>;
    /** `null`: the model names keys by a pattern. */
    knownKeys?: ReadonlySet<string> | null;
    nulls?: NullsSource;
    totalOrderKeys?: ReadonlyArray<readonly string[]>;
  } = {};

  /** @internal The adapter itself — for the core and for adapters, which address stores, not rows. */
  public get _store(): A {
    return this._guarded ?? this.adapter;
  }

  /**
   * This table or view with the rows of one owner (`@db.table.ownedBy`):
   * every read, count, search, change and delete gets the owner added, a new
   * row gets it filled in, and it can never be changed. A row of somebody
   * else is like a missing one. Related tables are bound to the same owner.
   *
   * ```typescript
   * const mine = invoices.of(tenantId)
   * await mine.findMany({ filter: { state: 'open' }, controls: {} })
   * ```
   *
   * @param owner - the value of the owner field; of an owner of several
   *   fields an object with all of them.
   * @throws DbError `OWNER_INVALID` for anything that is no owner — empty,
   *   an object or a list where a value is expected; `OWNER_MISSING` on a
   *   table without an owner, or a view that cannot tell owners apart.
   */
  public of(
    owner: OwnerOf<T>,
  ): AtscriptDbReadable<T, DataType, _FlatType, A, IdType, OwnProps, NavType> {
    const table = this._unbound("of");
    const fields = table._ownership?.fields;
    if (!fields) {
      const why = table._ownership
        ? `cannot be read for one owner: ${table._ownership.problem} — use ofAll(), or name its owner with @db.table.ownedBy`
        : "has no owner (@db.table.ownedBy)";
      throw ownerError("OWNER_MISSING", `"${this.tableName}" ${why}`);
    }
    return table._withOwner(ownerFor(fields, owner));
  }

  /**
   * This table or view with the rows of every owner — on purpose: the one
   * way past the owner. Its relations lead to the rows of every owner too.
   */
  public ofAll(): AtscriptDbReadable<T, DataType, _FlatType, A, IdType, OwnProps, NavType> {
    return this._unbound("ofAll")._all();
  }

  /**
   * Whose rows this table or view holds (`@db.table.ownedBy`): its owner
   * `fields`, or — a view that mixes owners — the `problem` why only
   * {@link ofAll} reads it. `undefined`: it has nothing to do with owners.
   */
  public get ownership(): TOwnership | undefined {
    return this._ownership;
  }

  /**
   * The owner this object is bound to by {@link of} (or `DbSpace.of`), a value
   * per owner field; `undefined` on the table itself and on {@link ofAll}.
   */
  public get owner(): Readonly<Record<string, string | number>> | undefined {
    return typeof this._rowsOf === "object" ? this._rowsOf.values : undefined;
  }

  /**
   * @internal The rows a controller serves a request: of every owner, or of
   * `owner` as {@link of} takes it, or an object that names its fields — also
   * on a table without an owner, for the related rows.
   */
  public _rowsOfOwner(rows: "all" | { owner: unknown }): this {
    if (rows === "all") return this._all();
    const fields = this._ownership?.fields;
    if (fields && isPlainObject(rows.owner)) {
      return this._unbound("of")._withOwner(ownerFor(fields, rows.owner, true));
    }
    return this._ownership
      ? (this.of(rows.owner as OwnerOf<T>) as this)
      : this._withOwner(namedOwner(rows.owner));
  }

  /** The table itself, to choose rows from; refused on an object that is bound to an owner. */
  private _unbound(method: string): this {
    if (typeof this._rowsOf === "object") {
      throw ownerError(
        "OWNER_INVALID",
        `"${this.tableName}" is bound to an owner already — ${method}() starts from the table itself`,
      );
    }
    return this._origin ?? this;
  }

  private _all(): this {
    return (this._allRows ??= this._derive("all"));
  }

  /**
   * @internal The rows a caller inside the library works on: all of them, on
   * a table with an owner; the table itself otherwise.
   */
  public _unowned(): this {
    return this._ownership ? (this._origin ?? this)._all() : this;
  }

  /**
   * @internal This table as related tables of `owner`'s rows see it: bound to
   * it. A table with other owner fields refuses every row; one without an
   * owner is as always, and leads to `owner`'s rows.
   */
  public _withOwner(owner: TRowOwner | "all"): this {
    if (owner === "all") return this._all();
    if (!this._ownership) return this._derive(owner);
    const owned = this._ownership.fields && ownedFields(this._ownership.fields, owner);
    if (owned) return this._derive(owner, owned);
    const refused = this._derive(owner);
    refused._refuseRows(
      this._ownership.fields
        ? `"${this.tableName}" belongs to ${fieldList(this._ownership.fields.map((f) => f.name))}, ` +
            `the owner here is known by ${fieldList(owner.names)}`
        : this._noOwnerMessage(),
    );
    return refused;
  }

  /** @internal The table of `type` with the rows this object leads to: of the same owner, or of all. */
  public _tableOf(type: TAtscriptAnnotatedType): ReturnType<TTableResolver> {
    return this._tableResolver?.(type);
  }

  /** An object over this table with rows of its own choice; the metadata and all caches are shared. */
  private _derive(rowsOf: TRowOwner | "all", owned?: readonly TOwnedField[]): this {
    const related = new Map<unknown, unknown>();
    const bind = <R>(resolver: ((type: never) => R) | undefined) =>
      resolver &&
      ((type: never): R => {
        if (!related.has(type)) related.set(type, withOwner(resolver(type), rowsOf));
        return related.get(type) as R;
      });
    // (the refusals of `_refuseRows` are not enumerable: they are not taken over)
    const table = Object.assign(Object.create(Object.getPrototypeOf(this) as object), this, {
      _meta: this._meta.layer(),
      _tableResolver: bind(this._tableResolver),
      _writeTableResolver: bind(this._writeTableResolver),
      adapter: this._store,
      _guarded: undefined,
      _allRows: undefined,
      _origin: this,
      _rowsOf: rowsOf,
      _owned: owned,
    }) as this;
    if (owned) {
      let stored: TStoredOwner | undefined;
      table._guard(() => (stored ??= table._storedOwner(owned)));
    }
    return table;
  }

  private _guard(owner: () => TStoredOwner): void {
    const store = this._store;
    const adapter = guardAdapter(store, this.tableName, owner);
    Object.assign(this, { _guarded: store, adapter });
  }

  /**
   * Makes this object refuse every row: at the adapter, and — before
   * anything else is looked at — in each method that reads or writes rows.
   */
  private _refuseRows(message: string): void {
    const refuse = (): never => {
      throw ownerError("OWNER_MISSING", message);
    };
    this._guard(refuse);
    for (const name of ROW_METHODS) {
      if (name in this) Object.defineProperty(this, name, { value: async () => refuse() });
    }
    for (const name of RELATED_ROW_METHODS) {
      if (name in this) Object.defineProperty(this, name, { value: refuse });
    }
  }

  private _noOwnerMessage(): string {
    const ownership = this._ownership!;
    if (!ownership.fields) {
      return `"${this.tableName}" cannot be read for one owner: ${ownership.problem} — ofAll() reads the rows of all owners`;
    }
    const names = ownership.fields.map((field) => field.name);
    const call = names.length === 1 ? `of(${names[0]})` : `of({ ${names.join(", ")} })`;
    return `The rows of "${this.tableName}" belong to an owner — say whose you mean with ${call}, or ofAll() for all of them`;
  }

  /** The owner as this table's adapter compares and stores it. */
  protected _storedOwner(owned: readonly TOwnedField[]): TStoredOwner {
    this._ensureBuilt();
    const store = this._store;
    const filter: Record<string, unknown> = {};
    const row: Record<string, unknown> = {};
    for (const { path, type, value } of owned) {
      filter[path] = store.prepareId(value, type);
      row[path] = value;
    }
    const stored = this._fieldMapper.prepareForWrite(row, this._meta, store);
    return {
      filter: this._fieldMapper.translateFilter(filter as FilterExpr, this._meta),
      columns: new Map(
        owned.map(({ path }) => {
          const column = this._meta.physicalPath(path);
          const keptByReplace = this._meta.insertOnly.has(path);
          return [column, { value: stored[column], path, keptByReplace }];
        }),
      ),
    };
  }

  /** `filter` on this table's rows, handed to the adapter of ANOTHER table: the owner added here. */
  private _ownedFilter(filter: FilterExpr | undefined): FilterExpr {
    const owned = this._owned;
    if (!owned) return filter ?? {};
    const own = Object.fromEntries(
      owned.map(({ path, type, value }) => [path, this._store.prepareId(value, type)]),
    ) as FilterExpr;
    return filter && !isEmptyObject(filter as Record<string, unknown>)
      ? ({ $and: [own, filter] } as FilterExpr)
      : own;
  }

  private _ownedQuery(query: Uniquery): Uniquery {
    return this._owned
      ? ({ ...query, filter: this._ownedFilter(query.filter) } as Uniquery)
      : query;
  }

  /** The host of this object's relational predicates, over the related tables as IT sees them. */
  private _linkRelationFilters(): void {
    if (this._meta.relationFilters || this._meta.navFields.size === 0) return;
    const resolver = this._tableResolver;
    if (!resolver) return;
    this._meta.relationFilters = createRelationFilterHost(
      this,
      (type) => resolver(type) as unknown as TRelationFilterOwner | undefined,
    );
  }

  /**
   * Whether the adapter loads `$with` relations itself. It joins the tables of
   * its store as they are, so an object that chose its rows never uses it:
   * each related table is read by its own object, with its own owner.
   */
  private _nativeRelations(): boolean {
    return this._origin === undefined && this.adapter.supportsNativeRelations();
  }

  /**
   * Sets the encryption service used for `@db.encrypted` fields.
   * Called by `DbSpace` after table/view creation when the space was
   * configured with an `encryption` options block.
   */
  public setEncryption(encryption: DbEncryption | undefined): void {
    this._encryption = encryption;
  }

  /** @internal Set by the owning `DbSpace` when it closes. */
  _spaceClosed = false;

  /** Why the table's relations do not fit its adapter's relation capabilities (set at build). */
  private _relationsProblem?: string;

  /** Ensures metadata is built. Called before any metadata access. */
  protected _ensureBuilt(): void {
    if (this._origin) {
      this._origin._ensureBuilt();
      this._linkRelationFilters();
      return;
    }
    if (this._spaceClosed) throw spaceClosedError();
    if (!this._meta.isBuilt) {
      this._meta.build(this.type, this._store, this.logger);
      this._linkRelationFilters();
      this._relationsProblem = relationCapabilityProblem(this._meta, this._store, this.tableName);
    }
    // The adapter's `filterOps` refuse a key field the core's own reads need.
    if (this._meta.filterOpsProblem) {
      throw new Error(`Table "${this.tableName}": ${this._meta.filterOpsProblem}`);
    }
    // e.g. a `@db.column.version.token` on an adapter without version tokens
    if (this._meta.adapterProblem) {
      throw new Error(`Table "${this.tableName}": ${this._meta.adapterProblem}`);
    }
    // e.g. a `@db.rel.via` relation on an adapter that reads relations in-read
    if (this._relationsProblem) {
      throw new Error(this._relationsProblem);
    }
    if (this._meta.encryptedFields.size > 0 && !this._encryption) {
      // Never silently store/read plaintext on a model that declares
      // @db.encrypted — fail fast at the first table use / schema sync.
      throw new DbError("ENC_CONFIG_MISSING", [
        {
          path: "",
          message:
            `Table "${this.tableName}" declares @db.encrypted fields but the DbSpace ` +
            `has no encryption configuration — pass { encryption: { defaultKeyId, keys } } ` +
            `to the DbSpace options`,
        },
      ]);
    }
  }

  /**
   * Built table metadata. Triggers a lazy build on first access — safe to call
   * from peer tables that need this one's relations / nav fields before any
   * operation has run against it directly.
   */
  public getMetadata(): TableMetadata {
    this._ensureBuilt();
    return this._meta;
  }

  protected _ensureSearchable(): void {
    if (this.adapter.isSearchable()) return;
    // Naming the vector index is the whole diagnostic when one exists — that is
    // the table whose author believes it is searchable. Which annotation grants
    // text search is adapter-specific (`@db.index.fulltext`, or Mongo's Atlas
    // `@db.mongo.search.*`), so the message does not guess at one.
    const hasVectorIndex = this.adapter.getSearchIndexes().some((i) => i.type === "vector");
    throw invalidQuery(
      "$search",
      `Table "${this.tableName}" has no text search index` +
        (hasVectorIndex ? " — a @db.search.vector index only answers vectorSearch()" : ""),
    );
  }

  /**
   * Engine-agnostic query-time guards (encrypted-field refs, $geoWithin shape).
   * `$snippet` is a text search's own control ({@link search} takes it out
   * first): any other read refuses it.
   */
  protected _guardQuery(query: Uniquery | undefined): void {
    if ((query?.controls as { $snippet?: unknown } | undefined)?.$snippet !== undefined) {
      throw invalidQuery(
        "$snippet",
        "$snippet applies to the rows of a text search ($search) — not to this read",
      );
    }
    guardQuery(this._meta, this.adapter, query as Parameters<typeof guardQuery>[2]);
  }

  /**
   * Guards a relational predicate operand against THIS table — the filter
   * guard and the path guard with the predicate's shared `state` (depth,
   * count, read/write mode). Called by the source table's relation host.
   *
   * @internal Core wiring for relational predicates; not consumer API.
   */
  public _guardRelationOperand(filter: FilterExpr, state: TRelGuardState): void {
    this._ensureBuilt();
    guardFilter(this._meta, this.adapter, filter);
    guardPaths(this._meta, this.adapter, { filter }, false, state);
  }

  /**
   * Translates a relational predicate operand for THIS table's adapter (its
   * own field mapper; nested predicates resolved at `depth + 1`).
   *
   * @internal Core wiring for relational predicates; not consumer API.
   */
  public _resolveRelationOperand(filter: FilterExpr, depth: number): FilterExpr {
    this._ensureBuilt();
    return this._fieldMapper.translateFilter(this._ownedFilter(filter), this._meta, depth);
  }

  /**
   * Translates a logical query (filter + controls) for THIS table's adapter
   * after the read guards — exactly what `findMany` hands the adapter.
   * For adapters that load `$with` relations natively and must address the
   * related table's physical names.
   *
   * @internal Adapter-facing surface; not part of the consumer API.
   */
  public _translateForAdapter(query: Uniquery): ReturnType<FieldMappingStrategy["translateQuery"]> {
    this._ensureBuilt();
    this._guardQuery(query);
    return this._fieldMapper.translateQuery(
      this._withStableSort(this._plannedSelect(this._ownedQuery(query))),
      this._meta,
    );
  }

  /** The `$select` of a read as the adapter gets it — the one step before every translation. */
  private _plannedSelect(query: Uniquery): Uniquery {
    return this._withHostSelect(this._withWholeExclusions(query));
  }

  /**
   * An exclusion `$select` as the paths it leaves out
   * ({@link TableMetadata.excludedPaths}).
   */
  private _withWholeExclusions(query: Uniquery): Uniquery {
    const select = (query.controls as UniqueryControls | undefined)?.$select as unknown;
    if (!isExclusionProjection(select)) return query;
    const keys = Object.keys(select);
    if (!keys.some((key) => key.includes("."))) return query;
    const kept = keys.filter((key) => select[key] === 1 || select[key] === true);
    const excluded = this._meta.excludedPaths(keys.filter((key) => !kept.includes(key)));
    if (kept.length + excluded.size === keys.length && [...excluded].every((key) => key in select))
      return query;
    const next = Object.fromEntries([
      ...[...excluded].map((key) => [key, 0] as const),
      ...kept.map((key) => [key, 1] as const),
    ]);
    return { ...query, controls: { ...query.controls, $select: next } } as Uniquery;
  }

  /**
   * `query` with a `$select` naming a `@db.compute.host` field planned by
   * {@link planHostSelect}: the host fields removed, their inputs added — a
   * host field never reaches the adapter. Any other
   * `$select` is kept as written; the db layer never fills nor strips.
   */
  private _withHostSelect(query: Uniquery): Uniquery {
    const hosts = this._meta.hostComputed;
    const raw = (query.controls as UniqueryControls | undefined)?.$select as unknown;
    if (hosts.size === 0 || !raw) return query;
    const names = Array.isArray(raw) ? raw : Object.keys(raw);
    if (!names.some((name) => typeof name === "string" && hosts.has(name))) return query;
    const controls: Record<string, unknown> = { ...query.controls };
    const { select } = planHostSelect(
      {
        hostComputedFields: hosts,
        preferredId: this._meta.preferredId,
        fallbackField: this._meta.columnDescriptors[0]?.path,
      },
      raw,
    );
    if (select === undefined) delete controls.$select;
    else controls.$select = select;
    return { ...query, controls } as Uniquery;
  }

  /**
   * Physical rows of THIS table → logical rows (field mapping, value
   * formatters, decryption) — what every read does before `$with` loading.
   * `controls` are the logical read controls the rows were read with.
   *
   * @internal Adapter-facing surface; not part of the consumer API.
   */
  public async _rowsFromAdapter(
    rows: Record<string, unknown>[],
    controls?: TReadControls,
  ): Promise<Record<string, unknown>[]> {
    this._ensureBuilt();
    const out = this._fromRead(rows, controls);
    await this._decryptRows(out);
    return out;
  }

  /**
   * Plans `withRelations` of THIS table for an adapter that reads relations
   * in-read (`supportsWithInRead()`), nested levels included — see
   * `resolveWithInRead`. `path` is the navigation chain above (messages).
   *
   * @internal Core wiring of in-read relations; not consumer API.
   */
  public _resolveWithInRead(withRelations: WithRelation[], path: string): TInReadPlan {
    this._ensureBuilt();
    return resolveWithInRead(this as unknown as TWithPlanHost, withRelations, path);
  }

  /**
   * {@link _rowsFromAdapter} for rows of an in-read adapter: the relation
   * values (`nodes`) are taken off each row first, converted by their
   * table's own `_rowsFromInRead` and attached to the logical rows.
   *
   * @internal Core wiring of in-read relations; not consumer API.
   */
  public async _rowsFromInRead(
    rows: Record<string, unknown>[],
    controls: TReadControls | undefined,
    nodes: readonly TInReadNode[],
  ): Promise<Record<string, unknown>[]> {
    this._ensureBuilt();
    // The adapter's own objects stay untouched: one related row may be the
    // same object under several parents (detaching deletes from the copies).
    const own = nodes.length > 0 ? rows.map((row) => ({ ...row })) : rows;
    const values = detachRelations(own, nodes, this.adapter);
    const out = this._fromRead(own, controls);
    await this._decryptRows(out);
    await attachRelations(out, values, nodes);
    return out;
  }

  /** Pre-split `encryptedFields` paths — computed once, reused on every read/write. */
  protected get _encryptedPaths(): Array<{ path: string; segments: string[]; leaf: string }> {
    return (this._once.encryptedPaths ??= [...this._meta.encryptedFields].map((path) => {
      const segments = path.split(".");
      return { path, segments, leaf: segments[segments.length - 1]! };
    }));
  }

  /**
   * Walks all but the last of `segments` down from `root`, returning the
   * object holding the leaf — or `undefined` when the path is unreachable
   * (a missing, non-object, or array step). With `cloneParents`, every
   * traversed object is shallow-cloned and re-linked so caller-shared
   * nested objects are never mutated.
   */
  protected _walkToLeafParent(
    root: Record<string, unknown>,
    segments: string[],
    cloneParents: boolean,
  ): Record<string, unknown> | undefined {
    let parent: Record<string, unknown> = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const next: unknown = parent[segments[i]!];
      if (next === null || typeof next !== "object" || Array.isArray(next)) {
        return undefined;
      }
      let child = next as Record<string, unknown>;
      if (cloneParents) {
        child = { ...child };
        parent[segments[i]!] = child;
      }
      parent = child;
    }
    return parent;
  }

  /**
   * Decrypts `@db.encrypted` fields on reconstructed rows (in place).
   * Non-envelope stored values follow the configured `onUnencrypted` policy.
   */
  protected async _decryptRows(rows: Array<Record<string, unknown>>): Promise<void> {
    const enc = this._encryption;
    if (this._meta.encryptedFields.size === 0 || rows.length === 0 || !enc) {
      return;
    }
    for (const row of rows) {
      for (const { path, segments, leaf } of this._encryptedPaths) {
        const parent = this._walkToLeafParent(row, segments, false);
        if (!parent) {
          continue;
        }
        const value = parent[leaf];
        if (value === undefined || value === null) {
          continue;
        }
        if (enc.isEnvelope(value)) {
          parent[leaf] = await enc.decrypt(value, { table: this.tableName, field: path });
        } else if (enc.onUnencrypted === "error") {
          throw new DbError("ENC_NOT_ENCRYPTED", [
            {
              path,
              message:
                `Field "${path}" on "${this.tableName}" holds a non-encrypted value while ` +
                `@db.encrypted is declared — set encryption.onUnencrypted: 'passthrough' ` +
                `to read legacy plaintext during a migration window`,
            },
          ]);
        }
        // 'passthrough' → return the raw value as-is; it re-encrypts on its next write.
      }
    }
  }

  // ── Public getters ────────────────────────────────────────────────────────

  /** Whether this readable is a view (overridden in AtscriptDbView). */
  public get isView(): boolean {
    return false;
  }

  /**
   * The table name other tables' foreign keys give this readable's rows —
   * how a `@db.rel.from` / `@db.rel.via` relation finds its foreign key: the
   * readable's own name; a managed view's, its entry table's (the relations
   * of a view are the ones it inherits from its entry).
   */
  public get relationTableName(): string {
    return this.tableName;
  }

  /** Returns the underlying adapter with its concrete type preserved. */
  public getAdapter(): A {
    return this.adapter;
  }

  /** The raw annotated type. */
  public get type(): TAtscriptAnnotatedType<TAtscriptTypeObject> {
    return this._type as TAtscriptAnnotatedType<TAtscriptTypeObject>;
  }

  /**
   * Lazily-built flat map of the table's fields (dot-notation paths → annotated
   * types): a navigation field is listed, nothing below it.
   */
  public get flatMap(): Map<string, TAtscriptAnnotatedType> {
    this._ensureBuilt();
    return this._meta.flatMap;
  }

  /** All computed indexes from `@db.index.*` annotations. */
  public get indexes(): Map<string, TDbIndex> {
    this._ensureBuilt();
    return this._meta.indexes;
  }

  /** Primary key field names from `@meta.id`. */
  public get primaryKeys(): readonly string[] {
    this._ensureBuilt();
    return this._meta.primaryKeys;
  }

  /**
   * Physical column lists that must be unique: the primary key (when declared)
   * followed by every unique index and every adapter-contributed unique field / key. Used by
   * conflict-ignoring inserts and view read pruning.
   */
  public get uniqueKeySets(): string[][] {
    this._ensureBuilt();
    // Computed once per table (metadata is immutable once built) — frozen, shared.
    this._uniqueKeySets ??= this._computeUniqueKeySets();
    return this._uniqueKeySets;
  }

  private _uniqueKeySets?: string[][];

  private _computeUniqueKeySets(): string[][] {
    const sets: string[][] = [];
    if (this._meta.primaryKeys.length > 0) {
      sets.push(this._meta.primaryKeys.map((f) => this._meta.physicalPath(f)));
    }
    for (const index of this._meta.indexes.values()) {
      if (index.type === "unique") sets.push(index.fields.map((f) => f.name));
    }
    // Single-field uniques an adapter contributes without a declared index
    // (e.g. a MongoDB `@meta.id` demoted below an explicit `_id`).
    for (const prop of this._meta.uniqueProps) {
      const column = this._meta.physicalPath(prop);
      if (!sets.some((s) => s.length === 1 && s[0] === column)) sets.push([column]);
    }
    // Multi-field uniques an adapter contributes (a MongoDB composite `@meta.id` beside `_id`)
    for (const key of this._meta.uniqueKeys) {
      sets.push(key.map((f) => this._meta.physicalPath(f)));
    }
    for (const set of sets) Object.freeze(set);
    return Object.freeze(sets) as string[][];
  }

  /** Preferred row identifier field names. Defaults to primary keys. */
  public get preferredId(): readonly string[] {
    this._ensureBuilt();
    return this._meta.preferredId;
  }

  /** Legitimate row-identifier shapes (primary key + every unique index). */
  public get identifications(): readonly TIdentification[] {
    this._ensureBuilt();
    return this._meta.getIdentifications();
  }

  /**
   * The {@link identifications} an id may resolve through when fields are
   * hidden per request: a unique index with a field that
   * fails `isFieldVisible` is dropped, as if it did not exist. Primary-key,
   * `preferredId` and `@meta.id` fields always count as visible. Without a
   * predicate, every identification.
   */
  public identificationsVisibleTo(
    isFieldVisible?: TIdResolveOptions["isFieldVisible"],
  ): readonly TIdentification[] {
    const all = this.identifications;
    if (!isFieldVisible) return all;
    const always = this._meta.getAlwaysAddressable();
    return all.filter((ident) => ident.fields.every((f) => always.has(f) || isFieldVisible(f)));
  }

  /**
   * Physical column name of the single `@meta.id` field, or `null` when the
   * schema has zero or multiple `@meta.id` fields. Used by adapters to return
   * the user's logical ID instead of the DB-generated one on insert.
   *
   * @internal Adapter-facing surface; not part of the consumer API.
   */
  public get metaIdPhysical(): string | null {
    this._ensureBuilt();
    if (this._metaIdPhysical === undefined) {
      const fields = this._meta.originalMetaIdFields;
      if (fields.length === 1) {
        const field = fields[0];
        this._metaIdPhysical = this._meta.columnMap.get(field) ?? field;
      } else {
        this._metaIdPhysical = null;
      }
    }
    return this._metaIdPhysical;
  }

  /**
   * Logical field name of the field annotated with `@db.column.version`, or
   * `undefined` when the table has no version column. This is the key used in
   * `$cas: { <versionColumn>: N }`, in write payloads, in rows read back, and in
   * `/meta`'s `versionColumn` — a `@db.column 'physical_name'` rename on the
   * field changes only the storage column (see {@link versionColumnPhysical}).
   */
  public get versionColumn(): string | undefined {
    this._ensureBuilt();
    return this._meta.versionField;
  }

  /**
   * The time series this table is (`@db.mongo.timeseries`), or `undefined`:
   * its rows are inserted, read and deleted by filter, on every adapter.
   */
  public get timeSeries(): TDbTimeSeries | undefined {
    this._ensureBuilt();
    return this._meta.timeSeries;
  }

  /**
   * Whether the table is append-only (`@db.table.appendOnly`): its rows are
   * inserted and read, never changed or removed, on every adapter.
   */
  public get appendOnly(): boolean {
    this._ensureBuilt();
    return this._meta.insertOnlyBy === "db.table.appendOnly";
  }

  /**
   * Physical column name of the `@db.column.version` field (after any
   * `@db.column` rename), or `undefined` when the table has no version column.
   * Adapters use it for the auto-bump, the CAS predicate, and the insert-time
   * `0` backfill — all of which operate on already-mapped physical rows.
   *
   * @internal Adapter-facing surface; not part of the consumer API.
   */
  public get versionColumnPhysical(): string | undefined {
    this._ensureBuilt();
    const field = this._meta.versionField;
    if (field === undefined) return undefined;
    return this._meta.columnMap.get(field) ?? field;
  }

  /**
   * Whether the version column holds a token the store issues
   * (`@db.column.version.token`) rather than a counter: the
   * adapter fills it, moves it on every write and compares `expectedVersion`
   * (a string) by equality — see `BaseDbAdapter.supportsVersionTokens()`.
   *
   * @internal Adapter-facing surface; not part of the consumer API.
   */
  public get versionToken(): boolean {
    this._ensureBuilt();
    return this._meta.versionToken;
  }

  /**
   * Physical column names of the `@db.onUpdate.inc` fields:
   * adapters add `col = col + 1` to every replace. Empty when there are none.
   *
   * @internal Adapter-facing surface; not part of the consumer API.
   */
  public get onUpdateIncPhysical(): readonly string[] {
    this._ensureBuilt();
    return (this._onUpdateIncPhysical ??= this._physicalNames(this._meta.onUpdateInc));
  }

  private _onUpdateIncPhysical?: readonly string[];

  /**
   * Physical column names of the insert-only fields (`number.timestamp.created`,
   * `@db.writable.create`): a full replace
   * keeps their stored values. Empty when there are none.
   *
   * @internal Adapter-facing surface; not part of the consumer API.
   */
  public get insertOnlyPhysical(): readonly string[] {
    this._ensureBuilt();
    return (this._insertOnlyPhysical ??= this._physicalNames(this._meta.insertOnly));
  }

  private _insertOnlyPhysical?: readonly string[];

  /** The physical columns of a set of top-level logical fields. */
  private _physicalNames(fields: ReadonlySet<string>): readonly string[] {
    return [...fields].map((field) => this._meta.columnMap.get(field) ?? field);
  }

  /**
   * Logical paths of the `@db.column.version.exempt` fields, including objects
   * whose direct children are all exempt. A patch that writes only these (and
   * no `$cas`) does not bump the version column. Empty when the table has no
   * `@db.column.version`.
   */
  public get versionExemptFields(): ReadonlySet<string> {
    this._ensureBuilt();
    return this._meta.versionExemptPaths;
  }

  /** Dimension fields from `@db.column.dimension`. */
  public get dimensions(): readonly string[] {
    this._ensureBuilt();
    return this._meta.dimensions;
  }

  /** Measure fields from `@db.column.measure`. */
  public get measures(): readonly string[] {
    this._ensureBuilt();
    return this._meta.measures;
  }

  /** Sync method for structural changes: 'drop' (lossy), 'recreate' (lossless), or undefined (manual). */
  public get syncMethod(): "drop" | "recreate" | undefined {
    return this._syncMethod;
  }

  /** Logical → physical column name mapping from `@db.column` (top-level only on document storage). */
  public get columnMap(): ReadonlyMap<string, string> {
    this._ensureBuilt();
    return this._meta.columnMap;
  }

  /** Default values from `@db.default.*`. */
  public get defaults(): ReadonlyMap<string, TDbDefaultValue> {
    this._ensureBuilt();
    return this._meta.defaults;
  }

  /** Fields excluded from DB via `@db.ignore` (and the `@db.compute.host` fields). */
  public get ignoredFields(): ReadonlySet<string> {
    this._ensureBuilt();
    return this._meta.ignoredFields;
  }

  /**
   * The view's `@db.compute.host` fields → the fields each reads (its
   * inputs; empty for a bare marker). No column: the host serving the view
   * fills them after the read — see `planHostSelect`.
   */
  public get hostComputedFields(): ReadonlyMap<string, readonly string[]> {
    this._ensureBuilt();
    return this._meta.hostComputed;
  }

  /**
   * `@db.column.derived` fields (logical name → what they read) — computed
   * from a JSON leaf of the same row, never written.
   */
  public get derivedFields(): ReadonlyMap<string, TDerivedColumn> {
    this._ensureBuilt();
    return this._meta.derivedFields;
  }

  /** Navigational fields (`@db.rel.to` / `@db.rel.from`) — not stored as columns. */
  public get navFields(): ReadonlySet<string> {
    this._ensureBuilt();
    return this._meta.navFields;
  }

  /** Physical field names used to invert exclude-mode `$select` into a SELECT list. */
  public get allPhysicalFields(): readonly string[] {
    this._ensureBuilt();
    return this._meta.allPhysicalFields;
  }

  /** Single-field unique index properties. */
  public get uniqueProps(): ReadonlySet<string> {
    this._ensureBuilt();
    return this._meta.uniqueProps;
  }

  /** Foreign key constraints from `@db.rel.FK` annotations. */
  public get foreignKeys(): ReadonlyMap<string, TDbForeignKey> {
    this._ensureBuilt();
    return this._meta.foreignKeys;
  }

  /** Navigational relation metadata from `@db.rel.to` / `@db.rel.from`. */
  public get relations(): ReadonlyMap<string, TDbRelation> {
    this._ensureBuilt();
    return this._meta.relations;
  }

  /**
   * The `@db.rel.FK` entry a `@db.rel.to` relation is backed by — paired
   * exactly like relation loading and nested writes pair them: by the
   * relation's alias when it has one, else by the target table. `undefined`
   * for an unknown name, a `@db.rel.from` / `@db.rel.via` relation (their key
   * lives on the other table) or a TO relation without a matching FK.
   */
  public foreignKeyOf(relationName: string): TDbForeignKey | undefined {
    const relation = this.relations.get(relationName);
    if (relation?.direction !== "to") return undefined;
    return findFKEntryForRelation(relation, this._meta.foreignKeys);
  }

  /**
   * Logical paths stored as ONE JSON column (`storage: "json"` — `@db.json`
   * fields and nested objects / arrays a relational adapter serializes): the
   * engine cannot address a sub-path of such a column in a projection,
   * filter or sort, so a permission layer treats it atomically (visible whole
   * or not at all). Navigation fields excluded; empty on document adapters
   * (they store nested values natively).
   */
  public get jsonParents(): ReadonlySet<string> {
    this._ensureBuilt();
    return this._meta.jsonParents;
  }

  /** The underlying database adapter instance. */
  public get dbAdapter(): A {
    return this.adapter;
  }

  /**
   * Enables or disables verbose (debug-level) DB call logging for this table/view.
   * When disabled (default), no log strings are constructed — zero overhead.
   */
  public setVerbose(enabled: boolean): void {
    this.adapter.setVerbose(enabled);
  }

  /** Precomputed logical dot-path → physical column name map. */
  public get pathToPhysical(): ReadonlyMap<string, string> {
    this._ensureBuilt();
    return this._meta.pathToPhysical;
  }

  /**
   * Physical column (or document path) of a logical field path —
   * `@db.column` renames and flattening applied.
   */
  public physicalPath(logical: string): string {
    this._ensureBuilt();
    return this._meta.physicalPath(logical);
  }

  /** Precomputed physical column name → logical dot-path map (inverse). */
  public get physicalToPath(): ReadonlyMap<string, string> {
    this._ensureBuilt();
    return this._meta.physicalToPath;
  }

  /** Descriptor for the primary ID field(s). */
  public getIdDescriptor(): TIdDescriptor {
    this._ensureBuilt();
    return {
      fields: [...this._meta.primaryKeys],
      isComposite: this._meta.primaryKeys.length > 1,
    };
  }

  /**
   * Physical rows of one read → logical rows: the field mapper's per-read
   * work (the derived read plan on document adapters) is done once for all
   * of them. Every read path funnels through here.
   */
  private _fromRead(
    rows: Record<string, unknown>[],
    controls: TReadControls | undefined,
    aliasKinds?: ReadonlyMap<string, TAliasKind>,
  ): Record<string, unknown>[] {
    const out = this._fieldMapper.reconstructRows(rows, this._meta, controls);
    if (aliasKinds?.size) coerceAliasValues(out, aliasKinds);
    else if (!controls?.$groupBy) this._dropUnknown(out, controls?.$select);
    return out;
  }

  /**
   * Takes off what the table stores and the model does not name: a column
   * `--safe` kept, one that a newer version of the app added. It may have been
   * `@db.writeOnly`, and nothing here knows that any more. A `$select` that
   * lists its fields reads nothing else, `$`-keys are values of the read.
   */
  private _dropUnknown(rows: Record<string, unknown>[], select: unknown): void {
    if (rows.length === 0 || (select && !isExclusionProjection(select))) return;
    if (this._once.knownKeys === undefined) {
      const { props, propsPatterns } = this.type.type;
      this._once.knownKeys =
        propsPatterns.length > 0
          ? null
          : new Set([
              ...props.keys(),
              ...[...this.flatMap.keys()].map((path) => path.split(".", 1)[0]!),
              ...(this._meta.nestedObjects ? ["_id"] : []),
            ]);
    }
    const known = this._once.knownKeys;
    if (!known) return;
    const unknownOf = (row: Record<string, unknown>) =>
      Object.keys(row).filter((key) => !known.has(key) && !key.startsWith("$"));
    // The rows of a SQL read all have the same columns
    const shared = this._meta.nestedObjects ? undefined : unknownOf(rows[0]!);
    if (shared?.length === 0) return;
    for (const row of rows) {
      for (const key of shared ?? unknownOf(row)) delete row[key];
    }
  }

  /**
   * Translates a read query for the adapter. A `$select` that leaves out a
   * key a `$with` relation joins on — a TO relation's foreign key, the key a
   * FROM / VIA relation is looked up by — is widened with it for the read,
   * and {@link _finishRead} strips it again once the
   * relations are loaded: the joined object never reads `null` just because
   * its key was not selected. A `$select` naming a `@db.compute.host` field
   * is planned first ({@link _plannedSelect}).
   */
  private _translateRead(query: Uniquery | undefined): TReadPlan {
    let readQuery = this._plannedSelect((query ?? {}) as Uniquery);
    let controls = readQuery.controls as UniqueryControls | undefined;
    let withRelations = controls?.$with as WithRelation[] | undefined;
    if (withRelations?.length) {
      // `$with: ["a.b"]` → `a($with=b)`.
      const nested = nestDottedWith(withRelations);
      if (nested !== withRelations) {
        withRelations = nested;
        controls = { ...controls, $with: nested } as UniqueryControls;
        readQuery = { ...readQuery, controls } as Uniquery;
      }
    }
    if (withRelations?.length && this.adapter.supportsWithInRead()) {
      // The adapter reads the relations itself, correlated by navigation
      // name: the whole tree is planned now, the root `$select` kept as is.
      const plan = this._resolveWithInRead(withRelations, "");
      readQuery = this._withStableSort(readQuery);
      const translated = this._fieldMapper.translateQuery(readQuery, this._meta);
      return {
        translated: { ...translated, controls: { ...translated.controls, $with: plan.entries } },
        controls: readQuery.controls as TReadControls | undefined,
        withRelations,
        inRead: plan.nodes,
        widened: [],
      };
    }
    let widened: string[] = [];
    if (withRelations?.length && controls?.$select) {
      const widen = this._widenSelectForWith(controls.$select, withRelations);
      if (widen) {
        readQuery = { ...readQuery, controls: { ...controls, $select: widen.select } } as Uniquery;
        widened = widen.added;
      }
    }
    readQuery = this._withStableSort(readQuery);
    return {
      translated: this._fieldMapper.translateQuery(readQuery, this._meta),
      controls: readQuery.controls as TReadControls | undefined,
      withRelations,
      // One level: each relation read plans its own nested `$with`.
      withPlan:
        withRelations?.length && !this._nativeRelations()
          ? planWith(this as unknown as TWithPlanHost, withRelations)
          : undefined,
      widened,
    };
  }

  /**
   * Reconstructs + decrypts a read's rows, keeps the ones `pick` selects (all
   * by default), loads their `$with` relations and strips widened keys.
   */
  private async _finishRead(
    results: Record<string, unknown>[],
    read: TReadPlan,
    pick?: (rows: Record<string, unknown>[]) => Record<string, unknown>[],
  ): Promise<Record<string, unknown>[]> {
    if (read.inRead) {
      const all = await this._rowsFromInRead(results, read.controls, read.inRead);
      return pick ? pick(all) : all;
    }
    const all = this._fromRead(results, read.controls);
    await this._decryptRows(all);
    const rows = pick ? pick(all) : all;
    if (read.withRelations?.length) {
      const host = this as unknown as TRelationLoaderHost;
      await (read.withPlan
        ? loadPlannedRelations(rows, read.withPlan, host)
        : loadRelationsImpl(rows, read.withRelations, host));
    }
    for (const key of read.widened) {
      for (const row of rows) deletePath(row, key);
    }
    return rows;
  }

  /**
   * `query` with {@link _withPkTieBreak} applied and its `$nulls` resolved
   * ({@link NullsSource.resolveSort}) — a copy when either changes.
   */
  protected _withStableSort(query: Uniquery): Uniquery {
    const controls = query.controls as UniqueryControls | undefined;
    const raw = controls?.$nulls;
    const source = this._nulls;
    const nulls =
      raw !== undefined || source.hasDefaults()
        ? source.resolveSort(controls?.$sort, raw)
        : undefined;
    const sort = this._withPkTieBreak(controls);
    if (!sort && nulls === raw) return query;
    const next: Record<string, unknown> = { ...controls };
    if (sort) next.$sort = sort;
    if (nulls) next.$nulls = nulls;
    else delete next.$nulls;
    return { ...query, controls: next } as Uniquery;
  }

  /** NULL-placement resolution for this table (`$nulls`, `@db.sort.nulls`). */
  private get _nulls(): NullsSource {
    return (this._once.nulls ??= new NullsSource({
      meta: this._meta.shared,
      tableName: this.tableName,
      isView: this.isView,
      supported: this.adapter.supportsNullsPlacement(),
    }));
  }

  /**
   * `$sort` with the primary-key tie-breaker appended, or
   * `undefined` when the read keeps its `$sort` as written. Rows that tie on
   * every `$sort` key otherwise come back in an engine-chosen order that can
   * differ between two reads, so offset pages overlap or skip rows. The
   * primary-key fields the `$sort` leaves out are appended in declaration
   * order, in the direction of the LAST `$sort` key (a backward index scan
   * serves `amount DESC, id DESC`).
   *
   * Unchanged when there is no `$sort` (no order is imposed), when the
   * `$sort` already names every field of the primary key or of a unique key
   * over non-nullable fields ({@link _totalOrderKeys}), when the table has no
   * primary key (a view without `@meta.id`), and on grouped / aggregate /
   * `$count` reads. Search, vector and geo relevance is never touched: the
   * key is appended only to an explicit `$sort`. Every read path applies it
   * ({@link _translateRead}, and {@link _translateForAdapter} for a native
   * `$with` loader), so nested relation rows get it too.
   */
  private _withPkTieBreak(
    controls: UniqueryControls | undefined,
  ): UniqueryControls["$sort"] | undefined {
    const sort = controls?.$sort as Record<string, unknown> | undefined;
    if (!sort || typeof sort !== "object") return undefined;
    const keys = Object.keys(sort);
    if (keys.length === 0 || !isRowRead(controls)) return undefined;
    const pk = this._meta.primaryKeys;
    if (pk.length === 0) return undefined;
    const sorted = new Set(keys.map((key) => this._meta.physicalPath(key)));
    if (this._totalOrderKeys().some((set) => set.every((column) => sorted.has(column)))) {
      return undefined;
    }
    const dir = sort[keys[keys.length - 1]!];
    const next: Record<string, unknown> = { ...sort };
    for (const field of pk) {
      if (!sorted.has(this._meta.physicalPath(field))) next[field] = dir;
    }
    return next as UniqueryControls["$sort"];
  }

  /**
   * Physical column sets that order rows totally: the primary key, then
   * every unique index (and adapter-contributed unique field) whose fields
   * are all non-nullable — a unique key over a nullable column admits
   * several NULLs, so it does not.
   */
  private _totalOrderKeys(): ReadonlyArray<readonly string[]> {
    if (this._once.totalOrderKeys) return this._once.totalOrderKeys;
    const meta = this._meta;
    const sets: string[][] = [];
    if (meta.primaryKeys.length > 0) {
      sets.push(meta.primaryKeys.map((f) => meta.physicalPath(f)));
    }
    for (const index of meta.indexes.values()) {
      if (index.type !== "unique") continue;
      // Index field names are physical; `optional` was resolved from the logical field.
      const total = index.fields.every(
        (f) => f.optional !== true && !meta.isNullable(meta.physicalToPath.get(f.name) ?? f.name),
      );
      if (total) sets.push(index.fields.map((f) => f.name));
    }
    for (const prop of meta.uniqueProps) {
      if (!meta.isNullable(prop)) sets.push([meta.physicalPath(prop)]);
    }
    return (this._once.totalOrderKeys = sets);
  }

  /** `$select` plus the join keys of `withRelations` it leaves out — `undefined` when none is missing. */
  private _widenSelectForWith(
    select: NonNullable<UniqueryControls["$select"]>,
    withRelations: WithRelation[],
  ): { select: NonNullable<UniqueryControls["$select"]>; added: string[] } | undefined {
    const keys = new Set<string>();
    for (const rel of withRelations) {
      for (const key of this._joinKeysOf(rel.name)) keys.add(key);
    }
    if (keys.size === 0) return undefined;
    if (isExclusionProjection(select)) {
      const added = [...keys].filter((key) => key in select);
      if (added.length === 0) return undefined;
      const next = { ...select };
      for (const key of added) delete next[key];
      return { select: next as NonNullable<UniqueryControls["$select"]>, added };
    }
    const named = new Set<string>(
      Array.isArray(select)
        ? select.filter((key): key is string => typeof key === "string")
        : Object.keys(select).filter((key) => (select as Record<string, unknown>)[key]),
    );
    // An empty projection reads every field.
    if (named.size === 0) return undefined;
    const added = [...keys].filter((key) => selfOrAncestor(key, named) === undefined);
    if (added.length === 0) return undefined;
    const next = Array.isArray(select)
      ? [...select, ...added]
      : { ...(select as Record<string, unknown>), ...Object.fromEntries(added.map((k) => [k, 1])) };
    return { select: next as NonNullable<UniqueryControls["$select"]>, added };
  }

  private readonly _joinKeysCache = new Map<string, readonly string[]>();

  /**
   * The keys of THIS table a `$with` relation joins on: a TO relation's
   * foreign-key fields; the fields a FROM relation's (or a VIA junction's)
   * foreign key references — typically the primary key. An adapter that
   * loads relations natively re-reads the rows by primary key, so it is
   * always included there. Empty for an unknown or nested (`a.b`) name.
   */
  private _joinKeysOf(relName: string): readonly string[] {
    let keys = this._joinKeysCache.get(relName);
    if (keys === undefined) {
      keys = [];
      const relation = this._meta.relations.get(relName);
      if (relation?.direction === "to") {
        keys = this._findFKForRelation(relation)?.localFields ?? [];
      } else if (relation && this._tableResolver) {
        const remote =
          relation.direction === "from"
            ? this._tableResolver(relation.targetType())
            : relation.viaType && this._tableResolver(relation.viaType());
        const fk =
          remote &&
          this._findRemoteFK(
            remote,
            this.relationTableName,
            relation.direction === "from" ? relation.alias : undefined,
          );
        keys = fk?.targetFields ?? [];
      }
      this._joinKeysCache.set(relName, keys);
    }
    // (not in the cache: only the table itself reads relations natively, not its `of()` objects)
    return this._nativeRelations() && this._meta.relations.has(relName)
      ? [...new Set([...keys, ...this.primaryKeys])]
      : keys;
  }

  /**
   * The fields of the RELATED table that `$with=<relName>` adds to its rows
   * when their inclusion `$select` leaves them out: the ones the relation is
   * joined by. Empty for an unknown relation, and on an adapter that reads
   * relations itself (it adds none).
   *
   * @internal Used by the HTTP layer; not part of the consumer API.
   */
  public _relatedJoinFields(relName: string): readonly string[] {
    this._ensureBuilt();
    const relation = this._meta.relations.get(relName);
    if (!relation || !this._tableResolver || this.adapter.supportsWithInRead()) return [];
    if (relation.direction === "to") return this._findFKForRelation(relation)?.targetFields ?? [];
    if (relation.direction === "from") {
      const remote = this._tableResolver(relation.targetType());
      return (
        (remote && this._findRemoteFK(remote, this.relationTableName, relation.alias)?.fields) ?? []
      );
    }
    const junction = relation.viaType && this._tableResolver(relation.viaType());
    if (!junction) return [];
    return this._findRemoteFK(junction, resolveRelationTargetTable(relation))?.targetFields ?? [];
  }

  /**
   * Pre-computed field metadata for adapter use. It includes ignored entries
   * (`fd.ignored`), navigation fields and their parts among them; read
   * {@link storedDescriptors} for stored fields.
   */
  public get fieldDescriptors(): readonly TDbFieldMeta[] {
    this._ensureBuilt();
    return this._meta.fieldDescriptors;
  }

  /**
   * The descriptors schema sync manages as columns: non-ignored, and on
   * nested-object adapters without the `@db.column.derived` fields (they store
   * nothing there). See `TableMetadata.columnDescriptors`.
   */
  public get columnDescriptors(): readonly TDbFieldMeta[] {
    this._ensureBuilt();
    return this._meta.columnDescriptors;
  }

  /**
   * The columns that hold a value of their own (non-ignored, not derived) —
   * what a table recreation copies and a full replace assigns. See
   * `TableMetadata.storedDescriptors`.
   */
  public get storedDescriptors(): readonly TDbFieldMeta[] {
    this._ensureBuilt();
    return this._meta.storedDescriptors;
  }

  /**
   * The target table of the navigation relation `navField`,
   * resolved through the table resolver this readable was built with (the
   * `DbSpace`'s). `undefined` when `navField` is not a relation of this table
   * or no resolver is available (a table constructed without a `DbSpace`).
   * Top-level relation names only — no dotted paths.
   *
   * ```typescript
   * const users = posts.relatedTable('author')
   * users?.primaryKeys // ['id']
   * ```
   */
  public relatedTable(navField: string): ReturnType<TTableResolver> {
    this._ensureBuilt();
    const targetType = this._meta.relations.get(navField)?.targetType();
    if (!targetType || !this._tableResolver) {
      return undefined;
    }
    return this._tableResolver(targetType);
  }

  /**
   * Resolves whether `path` references a real field — directly via `flatMap`
   * or through a nav relation by recursing into the target table: a table's
   * flatten stops at its navigation properties, so
   * `author.name` is the `name` of the table `author` leads to (wired by a
   * `DbSpace`; without a table resolver a path below a nav is `false`). A
   * path may cross the same relation any number of times
   * (`parent.parent.name`; callers cap the depth).
   *
   * Terminates on cyclic schemas: every hop consumes one path segment.
   */
  public isValidFieldPath(path: string): boolean {
    if (this.flatMap.has(path)) {
      return true;
    }
    const dotIdx = path.indexOf(".");
    if (dotIdx === -1) {
      return false;
    }
    const head = path.slice(0, dotIdx);
    const tail = path.slice(dotIdx + 1);
    const targetTable = this.relatedTable(head);
    if (!targetTable || typeof targetTable.isValidFieldPath !== "function") {
      return false;
    }
    return targetTable.isValidFieldPath(tail);
  }

  // ── Validation ────────────────────────────────────────────────────────────

  /**
   * Creates a new validator with custom options.
   */
  public createValidator(opts?: Partial<TValidatorOptions>): Validator<T, DataType> {
    return this._type.validator(opts) as Validator<T, DataType>;
  }

  // ── Read operations ────────────────────────────────────────────────────────

  /**
   * The row lock a `findOne` / `findMany` asked for (`opts.lock`),
   * validated — `undefined` when none was asked for.
   *
   * @throws DbError `INVALID_QUERY` — bad `lock` / `wait` value, a view, a
   *   grouped / aggregate / `$count` read, or no `withTransaction` scope of
   *   this table's adapter; `LOCK_NOT_SUPPORTED` — the adapter cannot lock.
   */
  private _readLock(query: Uniquery, opts: TReadLockOptions | undefined): TDbReadLock | undefined {
    const mode = opts?.lock;
    const wait = opts?.wait;
    if (mode === undefined) {
      if (wait !== undefined) throw invalidQuery("wait", "`wait` requires `lock`");
      return undefined;
    }
    if (mode !== "update" && mode !== "share") {
      throw invalidQuery("lock", `Unknown lock mode "${String(mode)}" — use 'update' or 'share'`);
    }
    if (wait !== undefined && !LOCK_WAITS.has(wait)) {
      throw invalidQuery(
        "wait",
        `Unknown lock wait "${String(wait)}" — use 'block', 'nowait' or 'skipLocked'`,
      );
    }
    if (this.isView) {
      throw invalidQuery(
        "lock",
        `Locking reads run on tables only — "${this.tableName}" is a view`,
      );
    }
    if (!isRowRead(query.controls as UniqueryControls | undefined)) {
      throw invalidQuery("lock", "A locking read cannot group, aggregate or $count rows");
    }
    if (!this.adapter.supportsReadLocks()) {
      throw new DbError("LOCK_NOT_SUPPORTED", [
        {
          path: "lock",
          message: `The adapter behind "${this.tableName}" cannot lock rows on read — use $cas / withOptimisticRetry`,
        },
      ]);
    }
    if (!this.adapter.inTransactionScope()) {
      throw invalidQuery(
        "lock",
        "A locking read requires a transaction — run it inside withTransaction() of this table's adapter",
      );
    }
    return { mode, wait: wait ?? "block" };
  }

  /**
   * Finds a single record matching the query.
   * The return type automatically excludes nav props unless they are
   * explicitly requested via `$with`.
   *
   * `opts.lock` makes it a locking read — see
   * {@link TReadLockOptions}:
   *
   * ```typescript
   * await adapter.withTransaction(async () => {
   *   const order = await orders.findOne({ filter: { id }, controls: {} }, { lock: 'update' })
   *   // … the row stays locked until the transaction ends
   * })
   * ```
   */
  public async findOne<Q extends DbReadQuery<OwnProps, NavType>>(
    query: DbReadArg<OwnProps, NavType, Q>,
    opts?: TReadLockOptions,
  ): Promise<DbResponse<DataType, NavType, Q> | null> {
    this._ensureBuilt();
    this._guardQuery(query as Uniquery);
    const lock = this._readLock(query as Uniquery, opts);
    return this._findOne(query as Uniquery, lock) as Promise<DbResponse<
      DataType,
      NavType,
      Q
    > | null>;
  }

  /** {@link findOne} of a guarded query with an already validated lock. */
  private async _findOne(query: Uniquery, lock: TDbReadLock | undefined): Promise<unknown> {
    const read = this._translateRead(query);
    const result = await this.adapter.findOne(
      lock ? { ...read.translated, lock } : read.translated,
    );
    if (!result) {
      return null;
    }
    const [row] = await this._finishRead([result], read);
    return row;
  }

  /**
   * Finds all records matching the query.
   * The return type automatically excludes nav props unless they are
   * explicitly requested via `$with`.
   *
   * `opts.lock` makes it a locking read — see
   * {@link TReadLockOptions}. Sort by the primary key when locking several
   * rows, so concurrent transactions take the locks in the same order.
   */
  public async findMany<Q extends DbReadQuery<OwnProps, NavType>>(
    query?: DbReadArg<OwnProps, NavType, Q>,
    opts?: TReadLockOptions,
  ): Promise<Array<DbResponse<DataType, NavType, Q>>> {
    this._ensureBuilt();
    query ??= { filter: {}, controls: {} } as unknown as DbReadArg<OwnProps, NavType, Q>;
    this._guardQuery(query as Uniquery);
    const lock = this._readLock(query as Uniquery, opts);
    const read = this._translateRead(query as Uniquery);
    const rows = await this._finishRead(
      await this.adapter.findMany(lock ? { ...read.translated, lock } : read.translated),
      read,
    );
    return rows as Array<DbResponse<DataType, NavType, Q>>;
  }

  /**
   * `findMany` for the generic `$with` loader. With `partitionBy` (logical
   * fields), `$skip` / `$limit` apply per group of rows sharing those fields'
   * values (`BaseDbAdapter.findManyPerPartition`); `pick` chooses which of the
   * read rows to keep before their own `$with` relations load.
   *
   * @internal Relation-loader surface; not part of the consumer API.
   */
  public async _findManyForRelation(
    query: Uniquery,
    opts: {
      partitionBy?: readonly string[];
      pick?: (rows: Record<string, unknown>[]) => Record<string, unknown>[];
    },
  ): Promise<Record<string, unknown>[]> {
    this._ensureBuilt();
    this._guardQuery(query);
    const read = this._translateRead(query);
    const results = opts.partitionBy
      ? await this.adapter.findManyPerPartition(
          read.translated,
          opts.partitionBy.map((field) => this._meta.physicalPath(field)),
        )
      : await this.adapter.findMany(read.translated);
    return this._finishRead(results, read, opts.pick);
  }

  /**
   * The refusals of {@link _findManyForRelation} for `query`, its nested
   * `$with` levels included, without a read.
   * @internal
   */
  public async _checkForRelation(query: Uniquery): Promise<void> {
    this._ensureBuilt();
    this._guardQuery(query);
    const read = this._translateRead(query);
    // (a `$select` that excludes every field is refused where it is first read)
    void read.translated.controls.$select?.asArray;
    await this._finishRead([], read);
  }

  /**
   * The read of THIS table's rows for a `$with` relation an adapter loads
   * natively, joined by `joinFields` (logical): guarded and translated like
   * {@link _findManyForRelation}, the keys its own `$with` joins by included.
   * The adapter hands the rows to {@link _finishRelationRead}.
   *
   * @internal Adapter-facing surface; not part of the consumer API.
   */
  public _planRelationRead(query: Uniquery, joinFields: readonly string[]): TReadPlan {
    this._ensureBuilt();
    this._guardQuery(query);
    const controls = query.controls as Record<string, unknown> | undefined;
    const excluded = excludedJoinKeys(controls, joinFields);
    if (excluded.length > 0 && isExclusionProjection(controls!.$select)) {
      // As written: reading the key must not hide that nothing else is left.
      const asWritten = { controls: { $select: controls!.$select } } as Uniquery;
      void this._translateRead(asWritten).translated.controls.$select?.asArray;
    }
    const read = this._translateRead({
      ...this._ownedQuery(query),
      controls: ensureSelectIncludesFields(controls, joinFields),
    } as Uniquery);
    return excluded.length > 0 ? { ...read, widened: [...read.widened, ...excluded] } : read;
  }

  /**
   * The physical rows of a {@link _planRelationRead} as logical rows, with
   * their own `$with` relations loaded.
   *
   * @internal Adapter-facing surface; not part of the consumer API.
   */
  public _finishRelationRead(
    rows: Record<string, unknown>[],
    read: TReadPlan,
  ): Promise<Record<string, unknown>[]> {
    return this._finishRead(rows, read);
  }

  /**
   * Loads `$with` relations onto rows already read by separate reads of the
   * related tables — for a relation a native loader leaves to the core.
   *
   * @internal Adapter-facing surface; not part of the consumer API.
   */
  public async _loadRelationsByReads(
    rows: Array<Record<string, unknown>>,
    withRelations: WithRelation[],
  ): Promise<void> {
    await loadPlannedRelations(
      rows,
      planWith(this as unknown as TWithPlanHost, withRelations),
      this as unknown as TRelationLoaderHost,
    );
  }

  /**
   * Counts records matching the query.
   */
  public async count(query?: DbReadQuery<OwnProps, NavType>): Promise<number> {
    this._ensureBuilt();
    query ??= { filter: {}, controls: {} } as DbReadQuery<OwnProps, NavType>;
    this._guardQuery(query as Uniquery);
    return this.adapter.count(this._fieldMapper.translateQuery(query as Uniquery, this._meta));
  }

  /**
   * Finds records and total count in a single logical call.
   */
  public async findManyWithCount<Q extends DbReadQuery<OwnProps, NavType>>(
    query: DbReadArg<OwnProps, NavType, Q>,
  ): Promise<{ data: Array<DbResponse<DataType, NavType, Q>>; count: number }> {
    this._ensureBuilt();
    this._guardQuery(query as Uniquery);
    const read = this._translateRead(query as Uniquery);
    const result = await this.adapter.findManyWithCount(read.translated);
    const rows = await this._finishRead(result.data, read);
    return {
      data: rows as Array<DbResponse<DataType, NavType, Q>>,
      count: result.count,
    };
  }

  // ── Aggregation ─────────────────────────────────────────────────────────

  /**
   * Executes an aggregate query with GROUP BY and aggregate functions.
   *
   * Validates:
   * - the controls: only aggregate controls (`$groupBy`, `$select`,
   *   `$having`, `$sort`, `$nulls`, `$rowOrder`, `$skip`, `$limit`, `$count`,
   *   `$search`, `$index`, `$from`; `$with` only empty) — anything else is
   *   `INVALID_QUERY`
   * - `$select` computed entries and calendar buckets (the shared normalizer,
   *   `normalizeComputedSelect`: shapes, unit, zone, alias, grouping)
   * - Plain fields in $select are a subset of $groupBy
   * - When dimensions/measures are defined (strict mode): $groupBy fields
   *   must be dimensions, aggregate $field values must be measures (or '*';
   *   a `countDistinct` field — each of a field list — may also be a dimension)
   * - conditional aggregates (`$where`) and `countDistinct` field lists: the
   *   adapter's `supportsConditionalAggregates()` / `supportsDistinctFieldLists()`,
   *   and a condition's fields pass the same rules as the filter's
   * - the path guard (a bucket source must pass `bucketSourceVerdict` —
   *   timestamp type, no JSON ancestor, a dimension in strict mode, an
   *   adapter with calendar buckets), the adapter's aggregate functions
   *   (`AGG_FN_NOT_SUPPORTED`) and calendar-bucket units
   *   (`BUCKET_NOT_SUPPORTED`)
   *
   * A query with `controls.$from` is a two-level aggregate:
   * the inner level is validated as a standalone grouped query over the
   * filter, then uniqu's `resolveNested` resolves both levels; the outer
   * level reads inner columns only. Needs `supportsNestedAggregates()`
   * (`AGG_NESTED_NOT_SUPPORTED`).
   *
   * Typed (like the db-client's): the filter by the table's
   * fields, the controls by `AggregateCheck`, the rows by `AggregateRows`. An
   * untyped table accepts any field; a query built at runtime is passed with a
   * cast (`query as never`) and answers plain rows.
   *
   * Translates field names, delegates to adapter.aggregate(),
   * then reverse-maps and applies fromStorage formatters on results.
   */
  public aggregate<const C extends DbAggregateControls<AggregateOwn<OwnProps>>>(query: {
    filter?: FilterExpr<FilterFields<AggregateOwn<OwnProps>>, NavType>;
    controls: C & AggregateControlsCheck<AggregateOwn<OwnProps>, C>;
    insights?: UniqueryInsights;
  }): Promise<
    unknown extends DataType
      ? Array<Record<string, any>>
      : AggregateRows<AggregateOwn<OwnProps>, { controls: C }>
  > {
    return this._aggregate(query as unknown as AggregateQuery | NestedAggregateQuery) as never;
  }

  /** {@link aggregate} over an untyped query. */
  private async _aggregate(
    query: AggregateQuery | NestedAggregateQuery,
  ): Promise<Array<Record<string, unknown>>> {
    this._ensureBuilt();
    query = withGroupBy(query);
    checkAggregateControls(query.controls as unknown as Record<string, unknown>);
    if (isNestedAggregate(query)) {
      return this._aggregateNested(query);
    }
    const checked = this._checkAggregate(query);
    if (checked.empty) return checked.empty;
    const { computed } = checked;
    const { $select } = query.controls;

    // NULL placement of `$sort` / `$rowOrder` keys
    const ordered = this._aggregateNulls(query, computed.rowOrder);

    // Translate and delegate
    const dbQuery = this._fieldMapper.translateAggregateQuery(
      ordered.query,
      this._meta,
      computed.buckets,
      computed.exprs,
      ordered.rowOrder,
    );
    const results = await this.adapter.aggregate(dbQuery);

    // Aggregate rows take the same reverse path as regular rows:
    // physical → logical names, fromStorage formatters, boolean /
    // decimal / JSON coercion of grouped columns, and a flattened leaf
    // (`stats__views`) nests as `{ stats: { views } }`. Keys that are not
    // columns — aggregate aliases such as `total` or `count_star`, calendar
    // bucket labels — are kept out of the column path (see
    // {@link _fromAggregateRead}): an alias named like a column is the alias's
    // value, never formatted as that column. Rows an adapter already returns
    // nested (MongoDB) pass through unchanged. A grouped derived field on a
    // document adapter is filled from its source path (the grouped dimension)
    // and the source pruned.
    return this._fromAggregateRead(
      results,
      query.controls,
      this._aliasKinds($select),
      computedAliases($select),
    );
  }

  /**
   * Aggregate rows through {@link _fromRead}, with the computed columns
   * (`aliases`) kept out of the column path: an alias named like a column
   * (`count(*):paid` next to a boolean `paid`, an alias equal to a renamed
   * column's physical name) is the alias's value, never formatted, coerced or
   * renamed as that column. `kinds` ({@link _aliasKinds}) are coerced by
   * what each alias holds after.
   */
  private _fromAggregateRead(
    rows: Record<string, unknown>[],
    controls: TReadControls,
    kinds: ReadonlyMap<string, TAliasKind>,
    aliases: ReadonlySet<string>,
  ): Record<string, unknown>[] {
    // The count of the groups is no row of the table.
    if (controls.$count) return rows;
    if (aliases.size === 0) return this._fromRead(rows, controls, kinds);
    const kept = rows.map((row) => {
      const values: Array<[string, unknown]> = [];
      for (const alias of aliases) {
        if (Object.hasOwn(row, alias)) {
          values.push([alias, row[alias]]);
          delete row[alias];
        }
      }
      return values;
    });
    const out = this._fromRead(rows, controls);
    out.forEach((row, i) => {
      for (const [alias, value] of kept[i]!) row[alias] = value;
    });
    if (kinds.size) coerceAliasValues(out, kinds);
    return out;
  }

  /**
   * Every rule of one grouped level read as a standalone query (the single
   * level of an aggregate, or the inner level of a two-level one) — see
   * {@link aggregate}. `empty` is the answer of a blank-but-present `$search`
   * (no rows), when the query must not run.
   */
  private _checkAggregate(query: AggregateQuery): {
    computed: TComputedSelect;
    empty?: Array<Record<string, unknown>>;
  } {
    const { $groupBy, $select } = query.controls;

    // Computed-entry shapes + calendar buckets, before any rule reads `$select`
    // (the rules below then meet only strings, aggregates and valid buckets).
    const computed = resolveComputedSelect(query.controls, this._meta, true);
    const { buckets } = computed;

    requireSelection(query.controls);

    // Validate: plain fields in $select must be in $groupBy
    if ($select) {
      const groupBySet = new Set($groupBy);
      for (const item of $select) {
        if (typeof item === "string" && !groupBySet.has(item)) {
          throw invalidQuery(
            "$select",
            `Plain field "${item}" in $select must also appear in $groupBy`,
          );
        }
      }
    }

    // Strict mode: validate dimensions/measures if any are defined
    const { dimensions, measures } = this._meta;
    if (isStrictTable(this._meta)) {
      const dimSet = new Set(dimensions);
      const measSet = new Set(measures);

      // A bucket alias groups by its source field, whose dimension rule is the
      // bucket source verdict's (the path guard, shared with moost-db's gate).
      const bucketAliases = new Set(buckets.map((b) => b.alias));
      const descriptors = new Map(this._meta.fieldDescriptors.map((fd) => [fd.path, fd]));
      for (const field of $groupBy) {
        if (bucketAliases.has(field)) continue;
        const fd = descriptors.get(field);
        const verdict = fd && groupSourceVerdict(fd, this._meta, this.adapter);
        // The path guard answers the physical rules; this check is the dimension rule.
        if (verdict ? !verdict.ok && verdict.code === "notDimension" : !dimSet.has(field)) {
          throw invalidQuery("$groupBy", `Field "${field}" is not a dimension`);
        }
      }

      if ($select) {
        for (const item of $select) {
          if (!isAggregateExpr(item)) continue;
          // Each field of a `countDistinct` field list is checked on its own.
          for (const field of aggregateColumns(item)) {
            if (measSet.has(field)) continue;
            // Counting distinct values is a question about a dimension as much
            // as a measure ("how many regions sold"), so either may be counted;
            // a representative row (`first` / `last`) reads either too.
            if (item.$fn === "countDistinct" || isFirstLast(item)) {
              if (dimSet.has(field)) continue;
              throw invalidQuery(
                "$select",
                `Aggregate field "${field}" is not a dimension or measure`,
              );
            }
            throw invalidQuery("$select", `Aggregate field "${field}" is not a measure`);
          }
        }
      }
    }

    // Quantity-ref dimension requirement: aggregating a field tagged with
    // `@db.amount.currency.ref` or `@db.unit.ref` must group by the referenced
    // sibling field — summing rows that mix currencies (or units) is wrong.
    const { quantityRefByField } = this._meta;
    if ($select && quantityRefByField.size > 0) {
      const groupBySet = new Set($groupBy);
      for (const item of $select) {
        if (!isAggregateExpr(item)) continue;
        for (const field of aggregateColumns(item)) {
          const refField = quantityRefByField.get(field);
          if (refField && !groupBySet.has(refField)) {
            throw invalidQuery(
              "$select",
              `Aggregate "${item.$fn}(${aggregateColumns(item).join(", ")})" requires "${refField}" in $groupBy — quantity-ref-tagged fields must be grouped by their dimension`,
            );
          }
        }
      }
    }

    // A grouped `$search` must answer for exactly the rows the same term returns
    // in the leaf list, so it takes the leaf path's two gates before dispatch:
    // the source must be able to run it, and a blank-but-present term matches
    // nothing (`search()` returns [] outright) rather than everything.
    const searchTerm = query.controls.$search;
    if (typeof searchTerm === "string" && searchTerm) {
      this._ensureSearchable();
      if (!searchTerm.trim()) {
        return { computed, empty: query.controls.$count ? [{ count: 0 }] : [] };
      }
      if (!this.adapter.supportsAggregateSearch()) {
        throw new DbError("AGG_SEARCH_NOT_SUPPORTED", [
          { path: "$search", message: DB_ERROR_MESSAGES.AGG_SEARCH_NOT_SUPPORTED },
        ]);
      }
    }

    // Encrypted-field guards: $groupBy / aggregate refs / $having / filter,
    // then the path guard and the adapter's calendar-bucket units.
    guardAggregate(this._meta, this.adapter, query, computed);
    return { computed };
  }

  /**
   * A two-level aggregate (`controls.$from`) — see
   * {@link aggregate}. Order: the shape of both levels (uniqu's
   * `resolveNested` without schema answers), the inner level as a standalone
   * grouped query (capabilities, encryption, strict mode — the gate a hidden
   * or unusable field meets), `resolveNested` again with the numeric answers
   * of the schema, then the outer level's adapter rules (aggregate functions,
   * arithmetic, conditions, field lists, calendar buckets over inner
   * timestamp columns).
   */
  private async _aggregateNested(
    query: NestedAggregateQuery,
  ): Promise<Array<Record<string, unknown>>> {
    if (!this.adapter.supportsNestedAggregates()) {
      throw new DbError("AGG_NESTED_NOT_SUPPORTED", [
        {
          path: "$from",
          message: DB_ERROR_MESSAGES.AGG_NESTED_NOT_SUPPORTED,
        },
      ]);
    }
    const controls = query.controls as unknown as Record<string, unknown>;
    resolveNestedOrThrow(controls, this._meta);
    requireSelection(controls);

    const inner = withGroupBy(innerAggregateQuery(query));
    const checked = this._checkAggregate(inner);
    // a blank `$search`: no rows — answered for the ROOT (its `$count`)
    if (checked.empty) return controls.$count ? [{ count: 0 }] : [];

    const resolution = resolveNestedOrThrow(controls, this._meta, metaIsNumericField(this._meta));
    const stage = controls.$from as Record<string, unknown>;
    const columns = innerColumnSources(stage, this._meta);
    guardNestedOuter(this._meta, this.adapter, controls, resolution, columns);
    checkOuterBucketSources(resolution, columns);

    // The inner level lists every inner column: its plain `$groupBy` keys
    // join its `$select` (the outer level may read any of them).
    const innerOrdered = this._aggregateNulls(withInnerKeys(inner), checked.computed.rowOrder);
    const innerQuery = this._fieldMapper.translateAggregateQuery(
      innerOrdered.query,
      this._meta,
      checked.computed.buckets,
      checked.computed.exprs,
      innerOrdered.rowOrder,
    );
    // The outer `$sort` keys that are inner `$groupBy` fields take their
    // `@db.sort.nulls` like any grouped field; any other key (an alias) a
    // request entry only.
    const sortKeys = Object.keys(query.controls.$sort ?? {});
    const sortAliases = new Set(sortKeys.filter((name) => columns.get(name)?.kind !== "key"));
    // The outer level is a grouped query over the inner columns (`aggregate()` defaulted its `$groupBy`).
    const outer = this._aggregateNulls(
      query as unknown as AggregateQuery,
      undefined,
      sortAliases,
    ).query;
    const dbQuery = this._fieldMapper.translateNestedAggregate(
      outer,
      this._meta,
      innerQuery,
      columns,
      resolution,
    );
    const results = await this.adapter.aggregate(dbQuery);
    // The outer computed columns, and outer keys that are inner computed columns, are no table
    // columns: such a key is coerced by what it holds (an inner `max` of a boolean, a `sum` of
    // a decimal), as the outer aggregates over it are.
    const aliases = computedAliases(outer.controls.$select);
    const kinds = this._aliasKinds(outer.controls.$select, (field) => columns.get(field)?.holds);
    for (const key of outer.controls.$groupBy) {
      const source = columns.get(key);
      if (source?.kind !== "computed") continue;
      aliases.add(key);
      if (source.holds !== undefined) kinds.set(key, source.holds);
    }
    return this._fromAggregateRead(results, outer.controls, kinds, aliases);
  }

  /**
   * A grouped read's `$nulls` resolved for its `$sort` keys (`aliases`,
   * the computed ones by default, take a request entry only) and its
   * `$rowOrder` keys — see {@link NullsSource}.
   */
  private _aggregateNulls(
    query: AggregateQuery,
    rowOrder: ResolvedRowOrderKey[] | undefined,
    aliases?: ReadonlySet<string>,
  ): { query: AggregateQuery; rowOrder: ResolvedRowOrderKey[] | undefined } {
    const controls = query.controls;
    const source = this._nulls;
    if (controls.$nulls === undefined && !source.hasDefaults()) return { query, rowOrder };
    const nulls = source.resolveSort(
      controls.$sort,
      controls.$nulls,
      aliases ?? computedAliases(controls.$select),
    );
    const next: AggregateQuery["controls"] = { ...controls };
    if (nulls) next.$nulls = nulls;
    else delete next.$nulls;
    return { query: { ...query, controls: next }, rowOrder: source.resolveRowOrder(rowOrder) };
  }

  /**
   * What each computed alias of `select` holds ({@link aliasKinds})
   * — its value is coerced by it on read: a `number` alias to a JS
   * number (engines may return numeric text or a bigint), a `decimal` /
   * `long` alias to its text, a `boolean` alias to a boolean. `kindOf` names
   * what a source holds (a table field; an inner column at the outer level
   * of a two-level aggregate).
   */
  private _aliasKinds(
    select: AggregateQuery["controls"]["$select"],
    kindOf: (field: string) => TAliasKind | undefined = (field) =>
      fieldKind(this._meta.descriptorByPath.get(field)),
  ): Map<string, TAliasKind> {
    return aliasKinds(select, kindOf);
  }

  // ── Search ──────────────────────────────────────────────────────────────

  /** Whether the underlying adapter supports text search. */
  public isSearchable(): boolean {
    return this.adapter.isSearchable();
  }

  /** Whether the adapter can filter on a given field (proxies adapter capability). */
  public canFilterField(fd: TDbFieldMeta): boolean {
    return this.adapter.canFilterField(fd);
  }

  /**
   * The filter operators the adapter executes on a field, `undefined` for no
   * restriction (proxies adapter capability).
   */
  public filterOps(fd: TDbFieldMeta): readonly (ComparisonOp | "$geoWithin")[] | undefined {
    return this.adapter.filterOps(fd);
  }

  /** Calendar-bucket units the adapter can group by (proxies adapter capability; empty = none). */
  public calendarBucketUnits(): ReadonlySet<BucketUnit> {
    return this.adapter.calendarBucketUnits();
  }

  /** Whether the adapter renders aggregate arithmetic (proxies adapter capability). */
  public supportsAggregateExpressions(): boolean {
    return this.adapter.supportsAggregateExpressions();
  }

  /** Whether the adapter renders conditional aggregates (`$where`; proxies adapter capability). */
  public supportsConditionalAggregates(): boolean {
    return this.adapter.supportsConditionalAggregates();
  }

  /** Whether the adapter renders `countDistinct` over a field list (proxies adapter capability). */
  public supportsDistinctFieldLists(): boolean {
    return this.adapter.supportsDistinctFieldLists();
  }

  /** Whether the adapter runs a text search in an aggregate (proxies adapter capability). */
  public supportsAggregateSearch(): boolean {
    return this.adapter.supportsAggregateSearch();
  }

  /** Whether the adapter runs two-level aggregates (`$from`; proxies adapter capability). */
  public supportsNestedAggregates(): boolean {
    return this.adapter.supportsNestedAggregates();
  }

  /** Aggregate functions the adapter renders (proxies adapter capability). */
  public aggregateFns(): ReadonlySet<AggregateFn> {
    return this.adapter.aggregateFns();
  }

  /**
   * Whether the adapter honours a requested NULL placement (`$nulls`,
   * `@db.sort.nulls`) — proxies adapter capability.
   */
  public supportsNullsPlacement(): boolean {
    return this.adapter.supportsNullsPlacement();
  }

  /** Whether the adapter can sort by a given field (proxies adapter capability). */
  public canSortField(fd: TDbFieldMeta): boolean {
    return this.adapter.canSortField(fd);
  }

  /** Returns available search indexes from the adapter. */
  public getSearchIndexes(): TSearchIndexInfo[] {
    return this.adapter.getSearchIndexes();
  }

  /**
   * Whether a text search on the index `indexName` (as {@link getSearchIndexes}
   * lists it) can return `$snippet` excerpts: the table is natively searchable
   * and its engine highlights that index.
   */
  public supportsSearchSnippets(indexName: string): boolean {
    return this.isSearchable() && this.adapter.supportsSearchSnippets(indexName);
  }

  /**
   * Full-text search with query translation and result reconstruction.
   * With `controls.$snippet` each row carries `$snippet` — see
   * {@link DbReadControls.$snippet}.
   */
  public async search<Q extends DbReadQuery<OwnProps, NavType>>(
    text: string,
    query: DbReadArg<OwnProps, NavType, Q>,
    indexName?: string,
  ): Promise<Array<DbResponse<DataType, NavType, Q> & DbSnippetRow<Q>>> {
    const read = this._prepareSearch(query as Uniquery, indexName);
    const results = await this.adapter.search(text, read.translated, indexName);
    const rows = await this._finishRead(withSnippetParts(results, read), read);
    return rows as Array<DbResponse<DataType, NavType, Q> & DbSnippetRow<Q>>;
  }

  /**
   * Full-text search with count for paginated search results (`$snippet` as
   * in {@link search}).
   */
  public async searchWithCount<Q extends DbReadQuery<OwnProps, NavType>>(
    text: string,
    query: DbReadArg<OwnProps, NavType, Q>,
    indexName?: string,
  ): Promise<{
    data: Array<DbResponse<DataType, NavType, Q> & DbSnippetRow<Q>>;
    count: number;
  }> {
    const read = this._prepareSearch(query as Uniquery, indexName);
    const result = await this.adapter.searchWithCount(text, read.translated, indexName);
    const rows = await this._finishRead(withSnippetParts(result.data, read), read);
    return {
      data: rows as Array<DbResponse<DataType, NavType, Q> & DbSnippetRow<Q>>,
      count: result.count,
    };
  }

  /**
   * The guarded, translated read of a text search; its `$snippet` (taken out
   * of the query before the read guards, which refuse it) is checked by
   * {@link _resolveSnippet} and handed to the adapter resolved.
   */
  private _prepareSearch(query: Uniquery | undefined, indexName: string | undefined): TReadPlan {
    this._ensureBuilt();
    this._ensureSearchable();
    const raw = (query?.controls as { $snippet?: unknown } | undefined)?.$snippet;
    if (raw === undefined) {
      this._guardQuery(query);
      return this._translateRead(query);
    }
    const { $snippet: _, ...controls } = query!.controls as Record<string, unknown>;
    const snippet = this._resolveSnippet(raw, controls, indexName);
    const rest = { ...query, controls } as Uniquery;
    this._guardQuery(rest);
    const read = this._translateRead(rest);
    const { translated } = read;
    return {
      ...read,
      translated: { ...translated, controls: { ...translated.controls, $snippet: snippet } },
    };
  }

  /**
   * A text search's `$snippet` for the adapter: its shape (`"field"` /
   * `"field:size"`), a read of rows (no `$groupBy`, aggregate `$select` or
   * `$count`), the index searched and the adapter's support for it
   * (`NOT_SUPPORTED`), then the field — a path a `$select` may name, and a
   * text (string) member of that index that is not `@db.encrypted`, with one
   * value per row (not a field of a list's elements).
   */
  private _resolveSnippet(
    raw: unknown,
    controls: Record<string, unknown>,
    indexName: string | undefined,
  ): TResolvedSnippet {
    const { field, size } = parseSnippet(raw);
    if (!isRowRead(controls as UniqueryControls)) {
      throw invalidQuery(
        "$snippet",
        "$snippet applies to the rows of a text search — not with $groupBy, an aggregate $select or $count",
      );
    }
    const index = findSearchIndex(
      this.adapter.getSearchIndexes().filter((info) => info.type !== "vector"),
      indexName,
    );
    if (!index) {
      throw searchIndexNotFound(indexName);
    }
    if (!this.adapter.supportsSearchSnippets(index.name)) {
      throw notSupported(
        `Search index "${index.name}" of table "${this.tableName}" cannot return snippets ($snippet)`,
        "$snippet",
      );
    }
    guardPath(this._meta, this.adapter, field, "select");
    const fd = this._meta.descriptorByPath.get(field);
    const member = index.fields === undefined || index.fields.includes(field);
    if (
      !fd ||
      !member ||
      resolveDesignType(fd.type) !== "string" ||
      this._meta.insideArray(field) ||
      selfOrAncestor(field, this._meta.encryptedFields) !== undefined
    ) {
      throw invalidQuery(
        "$snippet",
        `Field "${field}" is not a text field of search index "${index.name}"`,
      );
    }
    return { field: this._meta.physicalPath(field), size };
  }

  // ── Vector Search ─────────────────────────────────────────────────────

  /** Whether the underlying adapter supports vector similarity search. */
  public isVectorSearchable(): boolean {
    return this.adapter.isVectorSearchable();
  }

  /**
   * Vector similarity search with query translation and result reconstruction.
   * Rows come closest first; each carries a computed `$score`:
   * higher = closer, on the threshold's scale (`$threshold` /
   * `@db.search.vector.threshold`), so every returned row has
   * `$score >= threshold`. Returned under any `$select`.
   *
   * Overloads:
   * - `vectorSearch(vector, query?)` — uses default vector index
   * - `vectorSearch(indexName, vector, query?)` — targets a specific vector index
   */
  public async vectorSearch<Q extends DbReadQuery<OwnProps, NavType>>(
    vectorOrIndex: number[] | string,
    maybeVectorOrQuery?: number[] | DbReadArg<OwnProps, NavType, Q>,
    maybeQuery?: DbReadArg<OwnProps, NavType, Q>,
  ): Promise<Array<DbResponse<DataType, NavType, Q> & { $score: number }>> {
    const { vector, query, indexName } = this._resolveVectorSearchArgs<Q>(
      vectorOrIndex,
      maybeVectorOrQuery,
      maybeQuery,
    );
    this._ensureBuilt();
    this._guardVectorQuery(query as Uniquery | undefined, vector, indexName);
    const read = this._translateRead(query as Uniquery | undefined);
    const results = await this.adapter.vectorSearch(vector, read.translated, indexName);
    const rows = await this._finishRead(results, read);
    return rows as Array<DbResponse<DataType, NavType, Q> & { $score: number }>;
  }

  /**
   * Vector similarity search with count for paginated results. Rows carry
   * `$score` as in {@link vectorSearch}.
   *
   * Overloads:
   * - `vectorSearchWithCount(vector, query?)` — uses default vector index
   * - `vectorSearchWithCount(indexName, vector, query?)` — targets a specific vector index
   */
  public async vectorSearchWithCount<Q extends DbReadQuery<OwnProps, NavType>>(
    vectorOrIndex: number[] | string,
    maybeVectorOrQuery?: number[] | DbReadArg<OwnProps, NavType, Q>,
    maybeQuery?: DbReadArg<OwnProps, NavType, Q>,
  ): Promise<{
    data: Array<DbResponse<DataType, NavType, Q> & { $score: number }>;
    count: number;
  }> {
    const { vector, query, indexName } = this._resolveVectorSearchArgs<Q>(
      vectorOrIndex,
      maybeVectorOrQuery,
      maybeQuery,
    );
    this._ensureBuilt();
    this._guardVectorQuery(query as Uniquery | undefined, vector, indexName);
    const read = this._translateRead(query as Uniquery | undefined);
    const result = await this.adapter.vectorSearchWithCount(vector, read.translated, indexName);
    const rows = await this._finishRead(result.data, read);
    return {
      data: rows as Array<DbResponse<DataType, NavType, Q> & { $score: number }>,
      count: result.count,
    };
  }

  /**
   * {@link _guardQuery} for a vector search, which also refuses `$rank: false`:
   * the nearest rows ARE the result, so there is no unranked
   * vector search; and a `$threshold` that is not a finite number
   * (HTTP `$threshold=abc` arrives as `NaN`); and a vector of another length
   * than the index's (the one named, else the first, as adapters choose it).
   */
  private _guardVectorQuery(
    query: Uniquery | undefined,
    vector: number[],
    indexName: string | undefined,
  ): void {
    refuseUnranked(query?.controls, "vectorSearch results are similarity-ordered");
    const threshold = (query?.controls as { $threshold?: unknown } | undefined)?.$threshold;
    if (threshold !== undefined && !Number.isFinite(threshold)) {
      throw invalidQuery("$threshold", "$threshold must be a finite number");
    }
    for (const field of this._meta.fieldDescriptors) {
      const index = field.type?.metadata.get("db.search.vector");
      const name = index?.indexName || field.path;
      if (!index || (indexName && indexName !== name)) continue;
      if (Array.isArray(vector) && vector.length !== index.dimensions) {
        throw invalidQuery(
          "$vector",
          `The vector index "${name}" takes ${index.dimensions} numbers, got ${vector.length}`,
        );
      }
      break;
    }
    this._guardQuery(query);
  }

  /** Resolves overloaded vector search arguments into canonical form. */
  private _resolveVectorSearchArgs<Q>(
    vectorOrIndex: number[] | string,
    maybeVectorOrQuery?: number[] | Q,
    maybeQuery?: Q,
  ): { vector: number[]; query: Q | undefined; indexName: string | undefined } {
    if (Array.isArray(vectorOrIndex)) {
      // vectorSearch(vector, query?)
      return {
        vector: vectorOrIndex,
        query: maybeVectorOrQuery as Q | undefined,
        indexName: undefined,
      };
    }
    // vectorSearch(indexName, vector, query?)
    return { vector: maybeVectorOrQuery as number[], query: maybeQuery, indexName: vectorOrIndex };
  }

  // ── Geo Search ────────────────────────────────────────────────────────

  /** Whether the underlying adapter supports geospatial search. */
  public isGeoSearchable(): boolean {
    return this.adapter.isGeoSearchable();
  }

  /**
   * Distance-ranked geospatial search (mirrors {@link vectorSearch}).
   * Results are sorted by distance ascending; each row carries a computed
   * `$distance` field (meters from the query point). `$maxDistance` /
   * `$minDistance` (meters) ride in `query.controls`; user `$sort` is rejected.
   *
   * Overloads:
   * - `geoSearch(point, query?)` — uses the table's only geo index
   * - `geoSearch(indexName, point, query?)` — targets a specific geo index
   */
  public async geoSearch<Q extends DbReadQuery<OwnProps, NavType>>(
    pointOrIndex: [number, number] | string,
    maybePointOrQuery?: [number, number] | DbReadArg<OwnProps, NavType, Q>,
    maybeQuery?: DbReadArg<OwnProps, NavType, Q>,
  ): Promise<Array<DbResponse<DataType, NavType, Q> & { $distance: number }>> {
    const { point, query, indexName } = this._resolveGeoSearchArgs<Q>(
      pointOrIndex,
      maybePointOrQuery,
      maybeQuery,
    );
    const read = this._prepareGeoSearch(point, query, indexName);
    const results = await this.adapter.geoSearch(point, read.translated, indexName);
    const rows = await this._finishRead(results, read);
    return rows as Array<DbResponse<DataType, NavType, Q> & { $distance: number }>;
  }

  /**
   * Distance-ranked geospatial search with count for paginated results.
   *
   * Overloads:
   * - `geoSearchWithCount(point, query?)` — uses the table's only geo index
   * - `geoSearchWithCount(indexName, point, query?)` — targets a specific geo index
   */
  public async geoSearchWithCount<Q extends DbReadQuery<OwnProps, NavType>>(
    pointOrIndex: [number, number] | string,
    maybePointOrQuery?: [number, number] | DbReadArg<OwnProps, NavType, Q>,
    maybeQuery?: DbReadArg<OwnProps, NavType, Q>,
  ): Promise<{
    data: Array<DbResponse<DataType, NavType, Q> & { $distance: number }>;
    count: number;
  }> {
    const { point, query, indexName } = this._resolveGeoSearchArgs<Q>(
      pointOrIndex,
      maybePointOrQuery,
      maybeQuery,
    );
    const read = this._prepareGeoSearch(point, query, indexName);
    const result = await this.adapter.geoSearchWithCount(point, read.translated, indexName);
    const rows = await this._finishRead(result.data, read);
    return {
      data: rows as Array<DbResponse<DataType, NavType, Q> & { $distance: number }>,
      count: result.count,
    };
  }

  /** Resolves overloaded geo search arguments into canonical form. */
  private _resolveGeoSearchArgs<Q>(
    pointOrIndex: [number, number] | string,
    maybePointOrQuery?: [number, number] | Q,
    maybeQuery?: Q,
  ): { point: [number, number]; query: Q | undefined; indexName: string | undefined } {
    if (Array.isArray(pointOrIndex)) {
      // geoSearch(point, query?)
      return {
        point: pointOrIndex,
        query: maybePointOrQuery as Q | undefined,
        indexName: undefined,
      };
    }
    // geoSearch(indexName, point, query?)
    return {
      point: maybePointOrQuery as [number, number],
      query: maybeQuery,
      indexName: pointOrIndex,
    };
  }

  /** Shared geoSearch validation + query translation. */
  private _prepareGeoSearch(
    point: [number, number],
    query: Uniquery | undefined,
    indexName: string | undefined,
  ): TReadPlan {
    this._ensureBuilt();
    // Schema facts first, adapter capability last: a table without the geo
    // index answers the same on every adapter (PostgreSQL only learns PostGIS
    // for tables with geo columns), so a permission layer hiding an index can
    // answer exactly like a table that has none.
    const geoIndexes = [...this._meta.indexes.values()].filter((index) => index.type === "geo");
    if (geoIndexes.length === 0) {
      throw new DbError("GEO_INDEX_MISSING", [
        {
          path: "",
          message: geoIndexNotFoundMessage(this.tableName),
        },
      ]);
    }
    if (indexName !== undefined && !geoIndexes.some((index) => index.name === indexName)) {
      throw new DbError("GEO_INDEX_MISSING", [
        {
          path: indexName,
          message: geoIndexNotFoundMessage(this.tableName, indexName),
        },
      ]);
    }
    if (!this.adapter.isGeoSearchable()) {
      throw new DbError("GEO_NOT_SUPPORTED", [
        {
          path: "",
          message: `Geo search is not supported by the adapter behind table "${this.tableName}"`,
        },
      ]);
    }
    assertGeoPoint(point, "$center");
    const controls = (query?.controls ?? {}) as Record<string, unknown>;
    if (controls.$sort) {
      throw invalidQuery(
        "$sort",
        "geoSearch results are distance-ordered — $sort is not allowed on this path",
      );
    }
    refuseUnranked(controls, "geoSearch results are distance-ordered");
    for (const key of ["$maxDistance", "$minDistance"] as const) {
      const v = controls[key];
      if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) {
        throw invalidQuery(key, `${key} must be a non-negative number of meters`);
      }
    }
    this._guardQuery(query);
    return this._translateRead(query);
  }

  // ── Find by ID ──────────────────────────────────────────────────────────

  /**
   * Finds a single record by any type-compatible identifier — primary key
   * or unique index, a scalar or an object of its fields.
   * The return type excludes nav props unless `$with` is provided in controls.
   *
   * The id addresses exactly ONE row, primary key first —
   * see {@link resolveRowFilter}: when a scalar id equals one row's primary
   * key and another row's unique key, the primary-key row is returned.
   *
   * ```typescript
   * // Without relations — nav props stripped from result
   * const user = await table.findById('123')
   *
   * // With relations — only requested nav props appear
   * const user = await table.findById('123', { controls: { $with: [{ name: 'posts' }] } })
   *
   * // Locking read inside a transaction — see TReadLockOptions
   * const user = await table.findById('123', { lock: 'update' })
   * ```
   */
  public async findById<
    Q extends { controls?: DbRowControls<OwnProps, NavType> } = Record<string, never>,
  >(
    id: IdType | DbRowKey<OwnProps> | { toHexString(): string },
    query?: Q & TReadLockOptions & ValidControls<DbRowControls<OwnProps, NavType>, Q>,
  ): Promise<DbResponse<DataType, NavType, Q> | null> {
    return this.findOneByRow<{ controls?: DbRowControls<OwnProps, NavType> }>(id, {
      controls: query?.controls,
      lock: query?.lock,
      wait: query?.wait,
    }) as Promise<DbResponse<DataType, NavType, Q> | null>;
  }

  /**
   * Reads the ONE row an id addresses — resolved exactly like
   * {@link resolveRowFilter} (primary key first, `opts.scope` /
   * `opts.isFieldVisible` as there) — with `opts.controls` applied, in one
   * step: the identifications are probed in order with the caller's
   * controls and the first row found wins, so no pin-then-reread. The row
   * must also match `opts.scope` (an out-of-scope row answers `null` like a
   * missing one).
   *
   * `opts.lock` / `opts.wait` lock the row found — see
   * {@link TReadLockOptions}. The id is then resolved to its one row first
   * (an unlocked read, exactly like {@link resolveRowFilter}) and that row is
   * read with the lock: with `wait: 'skipLocked'` a row another transaction
   * holds answers `null` — never a lower-precedence identification naming a
   * different row.
   */
  public async findOneByRow<
    Q extends { controls?: DbRowControls<OwnProps, NavType> } = Record<string, never>,
  >(
    id: unknown,
    opts?: TRowResolveOptions &
      TReadLockOptions &
      Q &
      ValidControls<DbRowControls<OwnProps, NavType>, Q>,
  ): Promise<DbResponse<DataType, NavType, Q> | null> {
    this._ensureBuilt();
    const controls = opts?.controls ?? {};
    const candidates = this._idCandidates(id, opts);
    if (opts?.lock !== undefined || opts?.wait !== undefined) {
      // Validated up front — an id with no identification must still fail a misplaced lock.
      const lock = this._readLock({ filter: {}, controls } as Uniquery, opts);
      const pinned = await this._pinIdCandidates(candidates, opts?.scope);
      if (!pinned) return null;
      const query = { filter: this._andScope(pinned, opts?.scope), controls } as Uniquery;
      this._guardQuery(query);
      return this._findOne(query, lock) as Promise<DbResponse<DataType, NavType, Q> | null>;
    }
    for (const candidate of candidates) {
      const filter = this._andScope(candidate, opts?.scope);
      const row = await this.findOne({ filter, controls } as Uniquery<OwnProps, NavType>);
      if (row) return row as DbResponse<DataType, NavType, Q>;
    }
    return null;
  }

  /**
   * Resolve an id value (scalar or object) into a {@link FilterExpr} using the
   * same identifications as {@link findById}. Public so callers can
   * AND-combine the id-filter with a row-level read overlay before issuing
   * `findOne` (avoiding the existence leak that `findById` would cause).
   * `opts.isFieldVisible` drops unique indexes over hidden
   * fields — see {@link identificationsVisibleTo}.
   *
   * The result is a plain `$or` over every identification the id is
   * type-compatible with (a scalar can equal one row's primary key AND
   * another row's unique key), so it may match more than one row. Code that
   * must address exactly one row — writes, pre-images, `/one` reads — uses
   * {@link resolveRowFilter} instead.
   */
  public resolveIdFilter(id: unknown, opts?: TIdResolveOptions): FilterExpr | null {
    return this._resolveIdFilter(id, opts);
  }

  /**
   * Resolve an id value (scalar or object) into a filter that matches exactly
   * ONE row, deterministically and primary key first:
   *
   * - an id that yields a single identification (e.g. a numeric PK with no
   *   type-compatible unique key) resolves to it without a read;
   * - an object id carrying the complete primary key resolves by the primary
   *   key alone — exactly like a write payload is identified;
   * - otherwise the identifications are tried in order (primary key first,
   *   then each unique index): the first one that matches a row as the
   *   database compares (a case-insensitive key, numeric text for a number
   *   key) wins — the row `findById` returns — and the result is that row's
   *   exact primary-key filter;
   * - when none matches, the first identification is returned (it matches
   *   nothing, so callers answer "not found" as usual).
   *
   * `null` when the id resolves to no identification at all. Every write
   * (`deleteOne`, the guards' `current()`) and `findById` go through this
   * resolution; call it inside the write's transaction when the answer must
   * stay pinned. `opts.isFieldVisible` as in {@link resolveIdFilter}.
   *
   * `opts.scope` (a row-level overlay) restricts which rows count as matches
   * while the identifications are tried — a row outside it never shadows one
   * inside it, so the answer is the same as if that row did not exist. AND
   * the scope onto the result to exclude an out-of-scope row the id names
   * unambiguously. See {@link TRowResolveOptions}.
   */
  public async resolveRowFilter(
    id: unknown,
    opts?: TRowResolveOptions,
  ): Promise<FilterExpr | null> {
    this._ensureBuilt();
    return this._pinIdCandidates(this._idCandidates(id, opts), opts?.scope);
  }

  /**
   * Resolve an id value into a filter expression (the `$or` of
   * {@link _idCandidates}; a single candidate is returned as-is).
   */
  protected _resolveIdFilter(id: unknown, opts?: TIdResolveOptions): FilterExpr | null {
    const candidates = this._idCandidates(id, opts, false);
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0]!;
    return { $or: candidates } as FilterExpr;
  }

  /**
   * The ordered identification filters an id value can resolve through —
   * primary key first, then each unique index.
   *
   * When `preferredId` differs from the PK, scalar ids resolve only against
   * the preferred field (deterministic addressing). Otherwise scalars try PK
   * + every single-field unique index; objects try PK + compound unique
   * indexes. With `opts.isFieldVisible`, only the identifications
   * {@link identificationsVisibleTo} keeps are tried. With `pkWins` (the
   * default), an object id carrying the complete primary key yields the
   * primary-key filter alone.
   */
  protected _idCandidates(id: unknown, opts?: TIdResolveOptions, pkWins = true): FilterExpr[] {
    id = objectIdText(id);
    const pkFields = this.primaryKeys;
    const preferredFields = this.preferredId;
    const isExplicitPreferred =
      preferredFields.length !== pkFields.length ||
      preferredFields.some((f, i) => f !== pkFields[i]);
    const isScalar = id === null || typeof id !== "object";

    if (isScalar && isExplicitPreferred && preferredFields.length === 1) {
      const filter = this._tryFieldFilter(preferredFields[0]!, id);
      return filter ? [filter] : [];
    }

    const idObj = isScalar ? null : this._withOwnerKeys(id as Record<string, unknown>);
    if (idObj && pkWins && pkFields.length > 0) {
      const pkFilter = this._tryCompoundFilter(pkFields, idObj);
      if (pkFilter) return [pkFilter];
    }

    // Accept both scalar id and `{[field]: scalar}` object form.
    const tryScalarOrField = (field: string): FilterExpr | null => {
      const value = isScalar ? id : idObj![field];
      return value === undefined ? null : this._tryFieldFilter(field, value);
    };

    const candidates: FilterExpr[] = [];
    const identifications = this.identificationsVisibleTo(opts?.isFieldVisible);

    // Single-field identifications (PK + every single-field unique index).
    for (const ident of identifications) {
      if (ident.fields.length !== 1) continue;
      const filter = tryScalarOrField(ident.fields[0]!);
      if (filter) candidates.push(filter);
    }

    // Compound identifications (object form only). PK is unconditional;
    // compound unique indexes are fallback — only attempted when nothing
    // else has matched, so a single-field match wins over a compound one.
    if (idObj) {
      for (const ident of identifications) {
        if (ident.fields.length < 2) continue;
        if (ident.source !== "primaryKey" && candidates.length > 0) break;
        const filter = this._tryCompoundFilter(ident.fields, idObj);
        if (filter) candidates.push(filter);
      }
    }

    return candidates;
  }

  /** `key` with the owner's fields it leaves out: a key they are a part of is whole without them. */
  protected _withOwnerKeys(key: Record<string, unknown>): Record<string, unknown> {
    if (!this._owned) return key;
    const own = Object.fromEntries(this._owned.map(({ path, value }) => [path, value]));
    for (const field in key) if (key[field] !== undefined) own[field] = key[field] as never;
    return own;
  }

  /**
   * Picks the one row a list of identification candidates addresses — see
   * {@link resolveRowFilter}. A lone candidate needs no read. With a
   * non-empty `scope`, only rows matching it count as matches.
   */
  protected async _pinIdCandidates(
    candidates: FilterExpr[],
    scope?: FilterExpr,
  ): Promise<FilterExpr | null> {
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0]!;
    // One read over every candidate; the candidate order is applied in memory.
    const pkFields = this.primaryKeys;
    const select = new Set<string>(pkFields);
    for (const candidate of candidates) {
      for (const field in candidate) select.add(field);
    }
    const rows = (await this.findMany({
      filter: this._andScope({ $or: candidates } as FilterExpr, scope),
      controls: { $select: [...select] },
    } as Uniquery<OwnProps, NavType>)) as Array<Record<string, unknown>>;
    if (rows.length === 0) return candidates[0]!;
    // The first candidate a row carries exactly wins when nothing can
    // overrule it: it is the first candidate, or it names the only row read.
    // Otherwise an earlier candidate may match another row only as the store
    // compares (a case-insensitive collation, numeric text "0042" for the key
    // 42) — probe in order, as `findById` does.
    for (const [i, candidate] of candidates.entries()) {
      const row = rows.find((r) => rowMatchesKey(r, candidate as Record<string, unknown>));
      if (!row) continue;
      if (i === 0 || rows.length === 1) return this._storedPkFilter(row) ?? candidate;
      break;
    }
    return this._probeIdCandidates(candidates, scope);
  }

  /** Sequential fallback of {@link _pinIdCandidates}: first candidate matching a row wins. */
  private async _probeIdCandidates(
    candidates: FilterExpr[],
    scope?: FilterExpr,
  ): Promise<FilterExpr> {
    for (const candidate of candidates) {
      const pinned = await this._readPkFilter(candidate, scope);
      if (pinned) return pinned;
    }
    return candidates[0]!;
  }

  /**
   * The exact primary-key filter of `row` (values prepared like ids) — `null`
   * when the table has no primary key or `row` lacks a key field.
   */
  protected _pkFilterFrom(row: Record<string, unknown>): FilterExpr | null {
    const pkFields = this.primaryKeys;
    if (pkFields.length === 0) return null;
    const filter: FilterExpr = {};
    for (const field of pkFields) {
      const value = row[field];
      if (value === undefined) return null;
      const fieldType = this.flatMap.get(field);
      filter[field] = fieldType ? this.adapter.prepareId(value, fieldType) : value;
    }
    return filter;
  }

  /**
   * {@link _pkFilterFrom} of a row read from the store: its key compared as
   * stored, never normalized (a key stored before its field gained
   * `@normalize.*` still addresses its row).
   */
  protected _storedPkFilter(row: Record<string, unknown>): FilterExpr | null {
    const filter = this._pkFilterFrom(row);
    return filter && storedValuesFilter(filter);
  }

  /**
   * Reads the row `filter` (AND `scope`) matches and returns its exact
   * primary-key filter (`filter` itself on a table without one); `undefined`
   * when no row matches.
   */
  protected async _readPkFilter(
    filter: FilterExpr,
    scope?: FilterExpr,
  ): Promise<FilterExpr | undefined> {
    const pkFields = this.primaryKeys;
    const row = (await this.findOne({
      filter: this._andScope(filter, scope),
      controls: pkFields.length > 0 ? { $select: [...pkFields] } : {},
    } as Uniquery<OwnProps, NavType>)) as Record<string, unknown> | null;
    return row ? (this._storedPkFilter(row) ?? filter) : undefined;
  }

  /** `filter` AND a row scope — `filter` itself when the scope is absent or empty. */
  protected _andScope(filter: FilterExpr, scope?: FilterExpr): FilterExpr {
    return scope === undefined || isEmptyObject(scope as Record<string, unknown>)
      ? filter
      : ({ $and: [filter, scope] } as FilterExpr);
  }

  /** Build a single-key filter from `idObj` over `fields`, or null if any field is missing/incompatible. */
  private _tryCompoundFilter(
    fields: readonly string[],
    idObj: Record<string, unknown>,
  ): FilterExpr | null {
    const filter: FilterExpr = {};
    for (const field of fields) {
      const fieldType = this.flatMap.get(field);
      const raw = idObj[field];
      const value = fieldType ? keyPartValue(this._meta, field, fieldType, raw) : raw;
      if (value === undefined) return null;
      try {
        filter[field] = fieldType ? this.adapter.prepareId(value, fieldType) : value;
      } catch {
        return null;
      }
    }
    return filter;
  }

  /**
   * Attempts to build a single-field filter `{ field: preparedId }`.
   */
  private _tryFieldFilter(field: string, raw: unknown): FilterExpr | null {
    const fieldType = this.flatMap.get(field);
    const id = fieldType ? keyPartValue(this._meta, field, fieldType, raw) : raw;
    if (id === undefined) {
      return null;
    }
    try {
      const prepared = fieldType ? this.adapter.prepareId(id, fieldType) : id;
      return { [field]: prepared } as FilterExpr;
    } catch {
      return null;
    }
  }

  // ── Relation loading ($with) ─────────────────────────────────────────────

  /**
   * Loads `$with` relations onto rows already read (in place). Used by
   * adapters for nested `$with` delegation.
   *
   * Refused (`NOT_SUPPORTED`) on a table whose adapter reads
   * relations inside the read (`supportsWithInRead()`): request them with
   * `$with` on the read instead.
   */
  public async loadRelations(
    rows: Array<Record<string, unknown>>,
    withRelations: WithRelation[],
  ): Promise<void> {
    this._ensureBuilt();
    if (this.adapter.supportsWithInRead()) {
      throw notSupported(
        `loadRelations() is not available on "${this.tableName}": its adapter reads relations inside the read — request them with $with`,
        "$with",
      );
    }
    return loadRelationsImpl(
      rows,
      nestDottedWith(withRelations),
      this as unknown as TRelationLoaderHost,
    );
  }

  /**
   * Finds the FK entry that connects a `@db.rel.to` relation to its target.
   * Thin wrapper — delegates to relation-loader for shared use with db-table.ts write path.
   */
  protected _findFKForRelation(
    relation: TDbRelation,
  ): { localFields: string[]; targetFields: string[] } | undefined {
    return findFKForRelation(relation, this._meta.foreignKeys);
  }

  /**
   * Finds a FK on a remote table that points back to this table.
   * Thin wrapper — delegates to relation-loader for shared use with db-table.ts write path.
   */
  protected _findRemoteFK(
    targetTable: { foreignKeys: ReadonlyMap<string, TDbForeignKey> },
    thisTableName: string,
    alias?: string,
  ): TDbForeignKey | undefined {
    return findRemoteFK(targetTable, thisTableName, alias);
  }
}
