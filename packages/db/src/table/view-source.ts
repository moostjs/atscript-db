import type {
  AtscriptQueryNode,
  TAtscriptAnnotatedType,
  TAtscriptTypeObject,
  TMetadataMap,
} from "@atscript/typescript/utils";
import { createAnnotatedTypeNode, flattenAnnotatedType } from "@atscript/typescript/utils";

import { AGG_ANNOTATIONS, type TDbAggregateFn } from "../query/aggregate-fns";
import { computeOf } from "../query/query-tree";
import { isViewType, tableNameOf } from "../rel/relation-helpers";
import { aliasTargetOf } from "../shared/alias-target";
import { isUnstored, stopAtUnstored } from "../shared/nav-relation";
import { SEALS, isSealed } from "../shared/seals";
import { inheritedFields, viewEntryType } from "../shared/view-entry";
import { mapItems } from "../shared/object";
import { timeSeriesOf } from "../shared/time-series";
import { pathPresence } from "../shared/union-shape";
import type { TDbCollation } from "../types";
import { resolveDesignType } from "./db-readable";
import {
  columnOverrideApplies,
  documentPath,
  findAncestorInSet,
  isStructuredMixedUnion,
  relationalColumnName,
  selfOrAncestor,
} from "./table-metadata";

/**
 * Where a view reads one logical source path from, in PHYSICAL terms.
 *
 * Produced by {@link resolveViewSource} — a pure function of the source
 * table's annotated type that lays the table out with `TableMetadata`'s
 * rules (flattened `__` columns, `@db.column` renames, `@db.json` / array
 * JSON columns, document paths on nested-object adapters).
 */
export interface TViewSource {
  /**
   * Physical column (relational) or document path (nested-object adapters).
   * For a path inside a JSON column this is the JSON column; for a flattened
   * object it is the object's `__` prefix (no such column exists — its leaves do).
   */
  column: string;
  /** Segments inside {@link column} when the path descends into a JSON column (relational only). */
  jsonPath?: string[];
  /** Design type of the addressed node (`string`, `number`, `object`, `array`, …; `unknown` when undeclared). */
  designType: string;
  /** Set for a relational object stored as one column per leaf. */
  flattened?: true;
  /**
   * Set when the path is itself a JSON-stored column (relational) — a
   * `@db.json` field, an array or a structured mixed union — so
   * {@link column} holds its JSON text, not the typed value.
   */
  jsonColumn?: true;
  /**
   * Set when the path is, or lies inside, a JSON value — a `@db.json` field,
   * an array or a structured mixed union — whose leaves are stored as
   * written, not as their declared type's storage form (a `decimal` there is
   * text, never a MongoDB `Decimal128`). Both adapter families (relational:
   * with {@link jsonColumn} / {@link jsonPath}).
   */
  inJsonValue?: true;
  /**
   * `true` when the value may be absent: the path or an ancestor segment is
   * optional, or it reads inside a JSON-stored value.
   */
  optional: boolean;
  /**
   * Set when the path holds the time of a `@db.mongo.timeseries` table, which
   * MongoDB stores as a date (see `TDbFieldMeta.timeSeriesTime`).
   */
  timeSeriesTime?: true;
  /** The `@db.column.collate` the path compares with ({@link collateOf}). */
  collate?: TDbCollation;
}

/**
 * A view source as a view plan addresses it: a table, a view (managed or
 * external) or a `@db.alias` type over one of them.
 */
export interface TViewSourceRef {
  /**
   * Scope name — how join conditions, filters and column mappings refer to
   * the source: the physical {@link table} name, or the alias's type name
   * for a `@db.alias` type.
   */
  name: string;
  /** Physical table or view name (`tableNameOf` of the aliased type). */
  table: string;
  /** The table / view type that declares the columns (the alias target for an alias). */
  type: TAtscriptAnnotatedType;
  /** Set when `name` is a `@db.alias` type name rather than the physical name. */
  alias?: true;
}

/**
 * How a view plan addresses a source type: a plain table or view is scoped
 * by its physical name; a `@db.alias` type is scoped by its own type name
 * over the aliased table / view (`JOIN "employees" AS "Manager"`).
 */
export function viewSourceOf(type: TAtscriptAnnotatedType): TViewSourceRef {
  const target = aliasTargetOf(type);
  if (!target) {
    const table = tableNameOf(type);
    return { name: table, table, type };
  }
  if (aliasTargetOf(target)) {
    throw new Error(
      `@db.alias "${type.id ?? ""}" targets "${target.id ?? ""}", which is itself a @db.alias — alias the table or view directly`,
    );
  }
  return { name: type.id ?? "", table: tableNameOf(target), type: target, alias: true };
}

/** An aggregate column's function, source field and (conditional) row predicate. */
interface TViewAgg {
  aggFn: TDbAggregateFn;
  aggField: string;
  aggFilter?: AtscriptQueryNode;
}

/**
 * Reads a view field's `@db.agg.*` annotation: `{ field?, condition? }`,
 * `true` or the field name. A missing field or `true` is `'*'` (COUNT(*)).
 */
function readViewAgg(
  metadata: TAtscriptAnnotatedType["metadata"] | undefined,
): TViewAgg | undefined {
  for (const key of AGG_ANNOTATIONS) {
    const val = metadata?.get(key as any) as
      | true
      | string
      | { field?: string; condition?: AtscriptQueryNode }
      | undefined;
    if (val === undefined) continue;
    const aggFn = key.slice("db.agg.".length) as TDbAggregateFn;
    if (typeof val === "string") return { aggFn, aggField: val };
    if (val === null || typeof val !== "object") return { aggFn, aggField: "*" };
    return {
      aggFn,
      aggField: val.field ?? "*",
      ...(val.condition ? { aggFilter: val.condition } : {}),
    };
  }
  return undefined;
}

/**
 * Where a view field reads from: a field inherited from the entry
 * ({@link inheritedFields}) its own column, else its chain ref, else — on
 * the entry table — the aggregate's field, else the same-named field.
 * `sourceType` is `undefined` for an external view's untyped field (no entry
 * table).
 */
export function viewFieldSource(
  viewType: TAtscriptAnnotatedType,
  fieldName: string,
  fieldType: TAtscriptAnnotatedType,
  entry: TAtscriptAnnotatedType | undefined,
): {
  agg?: TViewAgg;
  chained: boolean;
  sourceType?: TAtscriptAnnotatedType;
  sourcePath: string;
} {
  if (inheritedFields(viewType).has(fieldName)) {
    return { chained: false, sourceType: entry, sourcePath: fieldName };
  }
  const agg = readViewAgg(fieldType.metadata);
  // A plain ref (a field typed with a named type, `status: OrderStatus`) is no
  // chain: it reads the entry table's same-named column like an untyped field.
  const chainRef = fieldType.ref?.field ? fieldType.ref : undefined;
  if (chainRef) {
    return { agg, chained: true, sourceType: chainRef.type(), sourcePath: chainRef.field };
  }
  const aggField = agg?.aggField;
  return {
    agg,
    chained: false,
    sourceType: entry,
    sourcePath: aggField && aggField !== "*" ? aggField : fieldName,
  };
}

/** Per-type layout index, built once per annotated type (`TableMetadata`'s build rules). */
interface TSourceIndex {
  flatMap: Map<string, TAtscriptAnnotatedType>;
  /** `@db.column` overrides by logical path (relational layout). */
  columnMap: Map<string, string>;
  /** The overrides a document applies — top-level only ({@link columnOverrideApplies}). */
  documentColumnMap: Map<string, string>;
  /** Paths without storage: `@db.ignore` and `@db.compute.host` fields, navigation relations. */
  unstored: Set<string>;
  /**
   * Outermost JSON-stored paths (`@db.json` objects and arrays) — arrays and
   * `@db.json` objects inside a JSON column are part of it, not separate roots.
   */
  jsonRoots: Set<string>;
  /** Outermost `@db.encrypted` paths (one opaque column each). */
  encrypted: Set<string>;
  /** Paths declared optional (the fallback of {@link pathPresence} inside an array). */
  optional: Set<string>;
  /** `@db.column.derived` paths → the JSON-leaf source path they read. */
  derived: Map<string, string>;
}

const indexCache = new WeakMap<TAtscriptAnnotatedType, TSourceIndex>();

function sourceIndex(type: TAtscriptAnnotatedType): TSourceIndex {
  const cached = indexCache.get(type);
  if (cached) return cached;
  const idx: TSourceIndex = {
    flatMap: new Map(),
    columnMap: new Map(),
    documentColumnMap: new Map(),
    unstored: new Set(),
    jsonRoots: new Set(),
    encrypted: new Set(),
    optional: new Set(),
    derived: new Map(),
  };
  if (type.type.kind === "object") {
    // Storage candidates, outer-first (sorted below): an encrypted or
    // JSON-stored path inside another one is covered by the outer column.
    const storage: Array<[path: string, json: boolean]> = [];
    // The flatten stops at unstored fields, as `TableMetadata.build`'s does.
    idx.flatMap = flattenAnnotatedType(type as TAtscriptAnnotatedType<TAtscriptTypeObject>, {
      excludePhantomTypes: true,
      stopAt: stopAtUnstored,
      onField: (path, fieldType, metadata) => {
        const column = metadata.get("db.column") as string | undefined;
        if (column) {
          idx.columnMap.set(path, column);
          if (columnOverrideApplies(path, true)) idx.documentColumnMap.set(path, column);
        }
        if (isUnstored(fieldType)) {
          idx.unstored.add(path);
        }
        if (metadata.has("db.column.derived") && fieldType.ref?.field) {
          idx.derived.set(path, fieldType.ref.field);
        }
        if (metadata.has("db.encrypted")) {
          storage.push([path, false]);
        } else if (
          metadata.has("db.json") ||
          resolveDesignType(fieldType) === "array" ||
          isStructuredMixedUnion(fieldType)
        ) {
          storage.push([path, true]);
        }
      },
    });
    storage.sort(([a], [b]) => a.split(".").length - b.split(".").length);
    for (const [path, json] of storage) {
      if (
        findAncestorInSet(path, idx.jsonRoots) === undefined &&
        findAncestorInSet(path, idx.encrypted) === undefined
      ) {
        (json ? idx.jsonRoots : idx.encrypted).add(path);
      }
    }
    for (const [path, node] of idx.flatMap) {
      if (path && node.optional) idx.optional.add(path);
    }
  }
  indexCache.set(type, idx);
  return idx;
}

/**
 * The read seals a view column inherits from the source path it reads:
 * `writeOnly` when the path or any ancestor object is
 * `@db.writeOnly` (a leaf of a sealed object is sealed too); `encrypted` when
 * the path itself is `@db.encrypted` (it reads the ciphertext column).
 * Reads the source's live field metadata, so a source VIEW whose own fields
 * inherited a seal (see `inheritViewFieldSeals`) passes it on.
 */
export function sourceFieldSeals(
  sourceType: TAtscriptAnnotatedType,
  logicalPath: string,
): { writeOnly: boolean; encrypted: boolean } {
  const { flatMap } = sourceIndex(sourceType);
  // Top-level props are read off the type itself: a seal stamped after the
  // (cached) index was built is on the prop, not on a flat-union copy.
  const props = sourceType.type.kind === "object" ? sourceType.type.props : undefined;
  const seals = { writeOnly: false, encrypted: false };
  let prefix = "";
  for (const segment of logicalPath.split(".")) {
    const node = prefix ? flatMap.get(`${prefix}.${segment}`) : props?.get(segment);
    prefix = prefix ? `${prefix}.${segment}` : segment;
    const metadata = node?.metadata;
    if (!metadata) break;
    if (metadata.has("db.writeOnly")) seals.writeOnly = true;
    if (prefix === logicalPath && metadata.has("db.encrypted")) seals.encrypted = true;
  }
  return seals;
}

/**
 * Carries the seals of the source's own fields below `sourcePath` onto the
 * same fields of `field`, an object (or array) view field that declares them again.
 * Each node on the way to a sealed field is copied: a named type's nodes are
 * shared with its other uses.
 */
export function sealNestedFields(
  viewType: TAtscriptAnnotatedType,
  field: TAtscriptAnnotatedType,
  sourceType: TAtscriptAnnotatedType,
  sourcePath: string,
): void {
  const sealed = sealedBelow(field, sourceType, sourcePath);
  if (sealed === field) return;
  field.type = sealed.type;
  indexCache.delete(viewType);
}

function sealedBelow(
  node: TAtscriptAnnotatedType,
  sourceType: TAtscriptAnnotatedType,
  path: string,
): TAtscriptAnnotatedType {
  const def = node.type;
  if (def.kind === "union") {
    const items = mapItems(def.items, (item) => sealedBelow(item, sourceType, path));
    return items === def.items ? node : copyNode(node, { ...def, items });
  }
  if (def.kind === "array") {
    const of = sealedBelow(def.of, sourceType, path);
    return of === def.of ? node : copyNode(node, { ...def, of });
  }
  if (def.kind !== "object") return node;
  let props: typeof def.props | undefined;
  for (const [key, prop] of def.props) {
    const propPath = `${path}.${key}`;
    let next = sealedBelow(prop, sourceType, propPath);
    const source = sourceFieldMetadata(sourceType, propPath);
    for (const seal of SEALS) {
      if (!source?.has(seal) || next.metadata.has(seal)) continue;
      if (next === prop) next = copyNode(prop, prop.type);
      next.metadata.set(seal, true);
    }
    if (next !== prop) (props ??= new Map(def.props)).set(key, next);
  }
  return props ? copyNode(node, { ...def, props }) : node;
}

/**
 * The first sealed field inside an array, JSON or encrypted value the view field
 * `viewPath` reads whole from `sourcePath` that the view field does not
 * declare (`undefined`: none): every read of the view would answer it.
 */
export function undeclaredSeal(
  viewType: TAtscriptAnnotatedType,
  viewPath: string,
  sourceType: TAtscriptAnnotatedType,
  sourcePath: string,
): { field: string; column: string } | undefined {
  const view = sourceIndex(viewType);
  const { flatMap, jsonRoots, encrypted } = sourceIndex(sourceType);
  const declares = (path: string) => {
    const own = viewPath + path.slice(sourcePath.length);
    return view.flatMap.has(own) && !view.unstored.has(own);
  };
  for (const [field, node] of flatMap) {
    if (!field.startsWith(`${sourcePath}.`) || !isSealed(node.metadata)) continue;
    const root = findAncestorInSet(field, jsonRoots) ?? findAncestorInSet(field, encrypted);
    if (root === undefined) continue;
    // The value taken whole: the stored one, or the part of it the view field reads
    const column = root.length > sourcePath.length ? root : sourcePath;
    if (declares(column) && !declares(field)) return { field, column };
  }
  return undefined;
}

/** The first sealed field below `path` (`undefined`: none). */
export function sealedFieldBelow(type: TAtscriptAnnotatedType, path: string): string | undefined {
  for (const [field, node] of sourceIndex(type).flatMap) {
    if (field.startsWith(`${path}.`) && isSealed(node.metadata)) return field;
  }
  return undefined;
}

function copyNode(
  node: TAtscriptAnnotatedType,
  type: TAtscriptAnnotatedType["type"],
): TAtscriptAnnotatedType {
  const { id, optional, ref } = node;
  return createAnnotatedTypeNode(type, new Map(node.metadata) as typeof node.metadata, {
    id,
    optional,
    ref,
  });
}

/**
 * The fields of a stored object an object view field declares: `true` = the
 * whole value of that key, an object = only these keys of it.
 */
export interface TViewPick {
  readonly [key: string]: true | TViewPick;
}

/**
 * What the object view field `viewPath` reads of the object stored at
 * `sourcePath` on a nested-object adapter — `undefined` when it declares
 * every stored field of it, or the source is no object (a JSON value and
 * ciphertext are read whole).
 */
export function viewFieldPick(
  viewType: TAtscriptAnnotatedType,
  viewPath: string,
  sourceType: TAtscriptAnnotatedType,
  sourcePath: string,
): TViewPick | undefined {
  const view = sourceIndex(viewType);
  const source = sourceIndex(sourceType);
  const pickAt = (viewAt: string, sourceAt: string): TViewPick | undefined => {
    if (source.jsonRoots.has(sourceAt) || source.encrypted.has(sourceAt)) return undefined;
    const pick: Record<string, true | TViewPick> = {};
    let narrowed = false;
    for (const key of childKeys(source, sourceAt)) {
      const child = `${viewAt}.${key}`;
      if (!view.flatMap.has(child) || view.unstored.has(child)) {
        narrowed = true;
        continue;
      }
      const inner = pickAt(child, `${sourceAt}.${key}`);
      if (inner) narrowed = true;
      pick[key] = inner ?? true;
    }
    return narrowed ? pick : undefined;
  };
  return pickAt(viewPath, sourcePath);
}

/** The stored fields directly below the object at `path`. */
function childKeys({ flatMap, unstored, derived }: TSourceIndex, path: string): string[] {
  const prefix = `${path}.`;
  const keys: string[] = [];
  for (const child of flatMap.keys()) {
    if (!child.startsWith(prefix) || child.includes(".", prefix.length)) continue;
    if (!unstored.has(child) && !derived.has(child)) keys.push(child.slice(prefix.length));
  }
  return keys;
}

/**
 * The annotations of one LOGICAL path of a source table (`undefined` for a
 * path the type does not declare).
 */
export function sourceFieldMetadata(
  sourceType: TAtscriptAnnotatedType,
  logicalPath: string,
): TMetadataMap<AtscriptMetadata> | undefined {
  return sourceIndex(sourceType).flatMap.get(logicalPath)?.metadata as
    | TMetadataMap<AtscriptMetadata>
    | undefined;
}

/**
 * The table field whose values view column `path` holds — the column it
 * reads, or the `min` / `max` over it — followed through views over views
 * ({@link viewFieldSource}'s rules at each hop): its path on the table and
 * its flattened node there (`table`: that table's type). `undefined` for a column with values of its own
 * (`count`, `countDistinct`, `sum`, `avg`, `@db.compute`), an external view's
 * column, and a path its source does not declare.
 */
export function viewColumnSource(
  viewType: TAtscriptAnnotatedType,
  path: string,
): { path: string; node: TAtscriptAnnotatedType; table: TAtscriptAnnotatedType } | undefined {
  let type = viewType;
  let sourcePath = path;
  const seen = new Set<TAtscriptAnnotatedType>();
  while (isViewType(type)) {
    const entry = viewEntryType(type);
    if (!entry || seen.has(type) || type.type.kind !== "object") return undefined;
    seen.add(type);
    const [top, ...rest] = sourcePath.split(".");
    const field = type.type.props.get(top);
    if (!field || (!inheritedFields(type).has(top) && computeOf(field) !== undefined)) {
      return undefined;
    }
    const source = viewFieldSource(type, top, field, entry);
    const aggFn = source.agg?.aggFn;
    if (!source.sourceType || (aggFn && aggFn !== "min" && aggFn !== "max")) return undefined;
    type = viewSourceOf(source.sourceType).type;
    sourcePath = [source.sourcePath, ...rest].join(".");
  }
  const node = sourceIndex(type).flatMap.get(sourcePath);
  return node && { path: sourcePath, node, table: type };
}

/**
 * Whether `path` of `type` (a table or a view) holds the time of a
 * `@db.mongo.timeseries` table — its own time field, or through views over it.
 */
function readsSeriesTime(type: TAtscriptAnnotatedType, path: string): boolean {
  const source = viewColumnSource(type, path);
  return source !== undefined && timeSeriesOf(source.table)?.time === source.path;
}

/** The `@db.column.collate` of `path`; on a view its own, else that of the field whose values it holds. */
export function collateOf(type: TAtscriptAnnotatedType, path: string): TDbCollation | undefined {
  const collate =
    sourceFieldMetadata(type, path)?.get("db.column.collate") ??
    viewColumnSource(type, path)?.node.metadata.get("db.column.collate");
  return collate as TDbCollation | undefined;
}

/**
 * Resolves a LOGICAL path of a source table (a view field's chain ref, an
 * aggregate's field, a predicate operand) to where it is physically stored.
 * Internal — `AtscriptDbView.resolveRefSource` is the public entry.
 *
 * Relational rules (`TableMetadata`'s): the outermost `@db.json`, array or
 * structured mixed union (`isStructuredMixedUnion`) node with segments remaining is the column and the rest becomes
 * {@link TViewSource.jsonPath}; a flattened leaf is its parent segments
 * joined with `__` plus its `@db.column` (or segment); a top-level field is
 * its `@db.column` or name. Nested-object adapters use the document path
 * (only a top-level key is renamed) and never a JSON path.
 *
 * A `@db.column.derived` path resolves to its generated
 * column on relational adapters and to its JSON-leaf source path on
 * nested-object adapters — always optional (the extraction yields NULL for a
 * missing or off-type leaf).
 *
 * A path the type does not declare resolves to itself — the database
 * reports the unknown column, as before.
 * @throws for a path without storage (`@db.ignore`, `@db.compute.host`, a navigation relation,
 *   or inside one), and — relational — for a path inside an `@db.encrypted` field.
 */
export function resolveViewSource(
  sourceType: TAtscriptAnnotatedType,
  logicalPath: string,
  nestedObjects: boolean,
): TViewSource {
  const idx = sourceIndex(sourceType);
  const node = idx.flatMap.get(logicalPath);
  const derivedSource = idx.derived.get(logicalPath);
  if (node && derivedSource !== undefined) {
    if (nestedObjects) {
      return { ...resolveViewSource(sourceType, derivedSource, true), optional: true };
    }
    return {
      column: relationalColumnName(logicalPath, idx.columnMap.get(logicalPath), false),
      designType: resolveDesignType(node),
      optional: true,
    };
  }
  // Before the unknown-path answer: the flatten lists an unstored field but
  // nothing below it, so a path inside one has no node of its own.
  const unstored = selfOrAncestor(logicalPath, idx.unstored);
  if (unstored !== undefined) {
    throw new Error(
      `"${logicalPath}" has no column — "${unstored}" is @db.ignore, host-computed or a navigation relation`,
    );
  }
  const jsonRoot = selfOrAncestor(logicalPath, idx.jsonRoots);
  const presence = pathPresence(sourceType, logicalPath);
  const optional =
    (presence === undefined
      ? selfOrAncestor(logicalPath, idx.optional) !== undefined
      : presence !== "required") ||
    (jsonRoot !== undefined && jsonRoot !== logicalPath);

  if (!node) {
    return { column: logicalPath, designType: "unknown", optional };
  }
  const designType = resolveDesignType(node);

  const inJsonValue = jsonRoot === undefined ? {} : { inJsonValue: true as const };
  const seriesTime = readsSeriesTime(sourceType, logicalPath)
    ? { timeSeriesTime: true as const }
    : {};
  const collate = collateOf(sourceType, logicalPath);
  const collated = collate === undefined ? {} : { collate };
  if (nestedObjects) {
    return {
      column: documentPath(idx.documentColumnMap, logicalPath),
      designType,
      optional,
      ...inJsonValue,
      ...seriesTime,
      ...collated,
    };
  }

  const encrypted = findAncestorInSet(logicalPath, idx.encrypted);
  if (encrypted !== undefined) {
    throw new Error(
      `"${logicalPath}" is inside the @db.encrypted field "${encrypted}" — reference "${encrypted}" itself`,
    );
  }
  if (jsonRoot !== undefined) {
    const column = relationalColumnName(
      jsonRoot,
      idx.columnMap.get(jsonRoot),
      jsonRoot.includes("."),
    );
    return jsonRoot === logicalPath
      ? { column, designType, optional, jsonColumn: true, ...inJsonValue }
      : {
          column,
          jsonPath: logicalPath.slice(jsonRoot.length + 1).split("."),
          designType,
          optional,
          ...inJsonValue,
        };
  }
  if (designType === "object" && !idx.encrypted.has(logicalPath)) {
    return { column: logicalPath.replace(/\./g, "__"), designType, flattened: true, optional };
  }
  return {
    column: relationalColumnName(
      logicalPath,
      idx.columnMap.get(logicalPath),
      logicalPath.includes("."),
    ),
    designType,
    optional,
    ...seriesTime,
    ...collated,
  };
}
