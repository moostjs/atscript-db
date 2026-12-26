import {
  createAnnotatedTypeNode,
  flattenAnnotatedType,
  formatValidatorMessage,
  isPhantomType,
} from "@atscript/typescript/utils";
import type {
  TAtscriptAnnotatedType,
  TAtscriptTypeArray,
  TAtscriptTypeObject,
  TMetadataMap,
  TValidatorPlugin,
  TValidatorPluginContext,
} from "@atscript/typescript/utils";

import { DepthLimitExceededError } from "./db-error";
import { DB_VALIDATOR_MESSAGES, type TDbValidatorErrorCode } from "./db-validator-messages";
import { getDbFieldOp } from "./ops";
import { getKeyProps } from "./patch/patch-types";
import { mergeStrategyPaths } from "./shared/merge-paths";
import { isNavRelation, navTargetType, stopAtUnstored } from "./shared/nav-relation";
import { findAncestorInSet, isPlainObject } from "./shared/object";
import { isDefaultedOnInsert, writableIn } from "./shared/server-stamped";
import { columnUnionBase, soleUnionMember } from "./shared/union-shape";
import { type TViaEntryOp, VIA_ENTRY_OPS, viaEntryWrite } from "./shared/via-entry";
import { writeOnlyPaths } from "./shared/write-only-paths";

export interface DbValidationContext {
  mode: "insert" | "replace" | "patch";
  /**
   * Flat map from the table — used to check if an array is a top-level array.
   * The table's own paths (the flatten stops at navigation and host-computed
   * fields, and at `@db.ignore` where the type carries it): a path below a nav
   * field is read in its target's own flat map.
   */
  flatMap?: Map<string, TAtscriptAnnotatedType>;
  /**
   * The write picks its rows by a filter, not by the payload's primary key
   * (`replaceMany(filter, data)`): a missing top-level
   * `@meta.id` is accepted in `replace` mode.
   */
  keyless?: boolean;
  /**
   * Fields (dot-paths) a `replace` accepts absent whatever their type
   * requires: the write keeps their stored values (`TWriteOptions.keep`).
   */
  kept?: ReadonlySet<string>;
  /**
   * The write fills the owner (`@db.table.ownedBy`) into the rows it stores:
   * nested ones of a table bound to an owner, and — in `@atscript/db-client` —
   * the rows of a controller, whose server does it. A missing one is accepted.
   */
  ownerFilled?: boolean;
  /** Precomputed nav field names — used to skip field-op validation inside TO/FROM/VIA/STORE relations. */
  navFields?: ReadonlySet<string>;
  /**
   * Depth-limit enforcement: `@db.depth.limit N` — a nested level reached
   * through more than `N` unbroken levels is refused. A `@db.rel.from` nav is
   * a level; a `@db.rel.via` nav is one when its entries create or change a
   * target row (an entry that only links an existing row by
   * its key is not, see `viaEntryWrite`). Set only on the root write call;
   * nested re-entries leave it unset so the root's check isn't repeated.
   */
  depthLimit?: number;
  /** A `@db.rel.to` object is a level as well (`TWriteOptions.countToLevels`). Set with {@link depthLimit}. */
  countToLevels?: boolean;
  /**
   * The primary key of the table a `@db.rel.via` nav field leads to — what
   * the depth gate tells a link-by-key entry by. Set with
   * {@link depthLimit}; without it every VIA entry counts as writing a row.
   */
  viaTargetKeys?: (nav: TAtscriptAnnotatedType) => readonly string[] | undefined;
}

/** Result of {@link buildValidationContext}. */
export interface ValidationContext {
  /** Flat map of dotted field paths → annotated types (same shape the server builds). */
  flatMap: Map<string, TAtscriptAnnotatedType>;
  /** Set of field paths that are navigation relations (TO/FROM/VIA/STORE). */
  navFields: ReadonlySet<string>;
}

/**
 * Builds a lightweight validation context from a deserialized Atscript type.
 *
 * This is the client-side equivalent of the server's `TableMetadata.build()`,
 * without any adapter-specific processing (physical columns, index resolution, etc.).
 * Like it, the flatten stops at navigation and host-computed fields, and at
 * `@db.ignore` where the type carries it (a `/meta` type does not): the field
 * is listed, its paths are not.
 *
 * @param type - A deserialized annotated type (from `deserializeAnnotatedType(meta.type)`).
 * @returns `flatMap` and `navFields` suitable for passing to `createDbValidatorPlugin` via `DbValidationContext`.
 */
export function buildValidationContext(
  type: TAtscriptAnnotatedType<TAtscriptTypeObject>,
): ValidationContext {
  const navFields = new Set<string>();
  const flatMap = flattenAnnotatedType(type, {
    topLevelArrayTag: "db.__topLevelArray",
    stopAt: stopAtUnstored,
    onField: (path, fieldType) => {
      if (isNavRelation(fieldType)) navFields.add(path);
    },
  });
  return { flatMap, navFields };
}

/** The maps of one table a patch path is read in — see {@link pathTable}. */
interface TPathTable {
  flatMap: Map<string, TAtscriptAnnotatedType>;
  navFields?: ReadonlySet<string>;
  mergePaths: ReadonlySet<string>;
}

/** Each navigation target's {@link TPathTable}, built once per target object type. */
const targetTables = new WeakMap<object, TPathTable>();

/** The type of the rows of navigation field `def`: a to-many one's element. */
function navElement(def: TAtscriptAnnotatedType): TAtscriptAnnotatedType {
  return def.type.kind === "array" ? (def.type as TAtscriptTypeArray).of : def;
}

/** The {@link TPathTable} of the table navigation field `def` leads to (a to-many one: its element's). */
function navTargetTable(def: TAtscriptAnnotatedType | undefined): TPathTable | undefined {
  const element = def && navElement(def);
  if (element?.type.kind !== "object") return undefined;
  let table = targetTables.get(element.type);
  if (!table) {
    const target = element as TAtscriptAnnotatedType<TAtscriptTypeObject>;
    table = { ...buildValidationContext(target), mergePaths: mergeStrategyPaths(target) };
    targetTables.set(element.type, table);
  }
  return table;
}

/**
 * The table a patch path belongs to: its maps and the path
 * relative to it. A table's flatten stops at its navigation properties, so a
 * path below one is read in the table the nearest nav ancestor leads to (hop
 * by hop: that table's own navs next); any other path in the root's
 * `flatMap`. One answer for the server and db-client — nested TO data
 * patches its own row (`author: { tags: { $insert: [...] } }`).
 */
function pathTable(
  dbCtx: DbValidationContext,
  root: TAtscriptAnnotatedType,
  path: string,
): TPathTable & { path: string } {
  let table: TPathTable = {
    flatMap: dbCtx.flatMap!,
    navFields: dbCtx.navFields,
    mergePaths: mergeStrategyPaths(root),
  };
  let rel = path;
  let nav: string | undefined;
  while (table.navFields && (nav = findAncestorInSet(rel, table.navFields)) !== undefined) {
    const target = navTargetTable(table.flatMap.get(nav));
    if (!target) break;
    table = target;
    rel = rel.slice(nav.length + 1);
  }
  return { ...table, path: rel };
}

/**
 * Reports error `code` at the current path: the code's English template
 * ({@link DB_VALIDATOR_MESSAGES}) filled with `params`, with both kept on the
 * error so a translator can render it in another language.
 */
function fail(
  ctx: TValidatorPluginContext,
  code: TDbValidatorErrorCode,
  params: Record<string, unknown> = {},
): false {
  ctx.error(formatValidatorMessage(DB_VALIDATOR_MESSAGES[code], params), undefined, undefined, {
    code,
    params,
  });
  return false;
}

/**
 * Whether the array at `path` is stored as part of one opaque value: it is a
 * `@db.json` field, or lies inside a `@db.json` / `@db.encrypted` one. (An
 * operator on the encrypted field itself is `ENC_FIELD_PATCH_OP`, answered
 * where the value is encrypted.)
 */
function isInsideOpaque(flatMap: TPathTable["flatMap"], path: string): boolean {
  if (flatMap.get(path)?.metadata?.has("db.json")) return true;
  let end = path.length;
  while ((end = path.lastIndexOf(".", end - 1)) !== -1) {
    const metadata = flatMap.get(path.slice(0, end))?.metadata;
    if (metadata?.has("db.json") || metadata?.has("db.encrypted")) return true;
  }
  return false;
}

/** Set of recognised array‑patch operator keys. */
const PATCH_OPS = new Set(["$replace", "$insert", "$upsert", "$update", "$remove"]);

/**
 * Returns `true` when `value` looks like a patch‑operator object
 * (at least one key is a recognised operator and no unknown keys).
 */
export function isPatchOperatorObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) {
    return false;
  }
  return keys.every((k) => PATCH_OPS.has(k));
}

/** Whether `value` is an object with at least one array-patch operator key. */
function hasPatchOperator(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).some((k) => PATCH_OPS.has(k))
  );
}

/**
 * Items of union / tuple / intersection types the plugin has visited. The
 * validator visits a complex type before its items, so an item is known here
 * by the time it is validated.
 */
const complexItems = new WeakSet<TAtscriptAnnotatedType>();

function markComplexItems(def: TAtscriptAnnotatedType): void {
  const kind = def.type.kind;
  if (kind === "union" || kind === "tuple" || kind === "intersection") {
    for (const item of (def.type as { items: TAtscriptAnnotatedType[] }).items) {
      complexItems.add(item);
    }
  }
}

/** Fields that hold the owner of a row (`@db.table.ownedBy`), of each table the plugin has visited. */
const ownerProps = new WeakSet<TAtscriptAnnotatedType>();

/** Notes the owner fields of table `table`, whose rows are of the object type `row`. */
function markOwnerProps(table: TAtscriptAnnotatedType, row: TAtscriptAnnotatedType): void {
  const names = table.metadata.get("db.table.ownedBy" as never) as string | string[] | undefined;
  if (names === undefined || row.type.kind !== "object") return;
  for (const name of Array.isArray(names) ? names : [names]) {
    const prop = row.type.props.get(name);
    if (prop) ownerProps.add(prop);
  }
}

/**
 * Per validation context: the paths (array indices as `*`) of the tuples and
 * the unions of several types the validator visited. Which item a field
 * below one belongs to is not known when defaults are applied, so its
 * default is not filled (`AtscriptDbTable._applyDefaults`) — and the field
 * is not optional on insert either.
 */
const ambiguousPaths = new WeakMap<DbValidationContext, Set<string>>();

/** `items.3.at` → `items.*.at` */
function schemaPath(path: string): string {
  return path.replace(/(^|\.)\d+(?=\.|$)/g, "$1*");
}

function markAmbiguous(dbCtx: DbValidationContext, def: TAtscriptAnnotatedType, path: string) {
  const kind = def.type.kind;
  if (kind === "tuple" || (kind === "union" && !soleUnionMember(def))) {
    let paths = ambiguousPaths.get(dbCtx);
    if (!paths) ambiguousPaths.set(dbCtx, (paths = new Set()));
    paths.add(schemaPath(path));
  }
}

/** Whether `path` lies below a tuple or a union of several types (see {@link ambiguousPaths}). */
function belowAmbiguous(dbCtx: DbValidationContext, path: string): boolean {
  const paths = ambiguousPaths.get(dbCtx);
  if (!paths) return false;
  const schema = schemaPath(path);
  for (let dot = schema.lastIndexOf("."); dot !== -1; dot = schema.lastIndexOf(".", dot - 1)) {
    if (paths.has(schema.slice(0, dot))) return true;
  }
  return false;
}

/** Per validated root type: schema path → whether it lies below a tuple / union of several types. */
const ambiguousByRoot = new WeakMap<TAtscriptAnnotatedType, Map<string, boolean>>();

/**
 * {@link belowAmbiguous} read from the type itself: walks `path` from `root`
 * (the validator's own type) and answers whether a tuple or a union of
 * several types lies on the way. The visit-based answer misses a union the
 * plugin was not consulted for — a caller that runs this plugin only for
 * absent values (a form's server-managed check) never shows it the union
 * holding the value.
 */
function pathBelowAmbiguous(root: TAtscriptAnnotatedType, path: string): boolean {
  let cache = ambiguousByRoot.get(root);
  if (!cache) ambiguousByRoot.set(root, (cache = new Map()));
  const schema = schemaPath(path);
  let answer = cache.get(schema);
  if (answer === undefined) {
    answer = false;
    let type: TAtscriptAnnotatedType | undefined = root;
    for (const seg of schema.split(".")) {
      if (type.type.kind === "union") {
        const member = soleUnionMember(type);
        if (!member) {
          answer = true;
          break;
        }
        type = member;
      }
      const kind: string = type.type.kind;
      if (kind === "tuple") {
        answer = true;
        break;
      }
      type =
        kind === "array"
          ? seg === "*"
            ? (type.type as TAtscriptTypeArray).of
            : undefined
          : kind === "object"
            ? (type.type as TAtscriptTypeObject).props.get(seg)
            : undefined;
      if (!type) break;
    }
    cache.set(schema, answer);
  }
  return answer;
}

/**
 * Validator plugin for database operations.
 *
 * Handles navigation field constraints and delegates to the standard validator
 * for type checking. The annotated type tree already includes nav fields with
 * their full target types — this plugin controls WHEN recursion is allowed
 * based on the operation mode (insert/replace/patch).
 *
 * Replaces the old `navFieldsValidatorPlugin` (which blindly skipped all nav
 * fields) and `_checkNavProps()` (which validated constraints separately).
 */
export function createDbValidatorPlugin(): TValidatorPlugin {
  return (ctx, def, value) => {
    const dbCtx = ctx.context as DbValidationContext | undefined;
    if (!dbCtx) {
      return undefined;
    }
    markComplexItems(def);
    markAmbiguous(dbCtx, def, ctx.path);

    // ── db.geoPoint range validation ─────────────────────────────────────────
    // [lng, lat] in GeoJSON order: longitude first. Enforced on every write.
    const typeTags = (def.type as { tags?: ReadonlySet<string> }).tags;
    if (typeTags?.has("geoPoint") && value !== undefined && value !== null) {
      if (
        !Array.isArray(value) ||
        value.length !== 2 ||
        typeof value[0] !== "number" ||
        typeof value[1] !== "number" ||
        !Number.isFinite(value[0]) ||
        !Number.isFinite(value[1])
      ) {
        return fail(ctx, "GEO_POINT_SHAPE");
      }
      if (value[0] < -180 || value[0] > 180) {
        return fail(ctx, "GEO_LONGITUDE_RANGE", { value: value[0] });
      }
      if (value[1] < -90 || value[1] > 90) {
        return fail(ctx, "GEO_LATITUDE_RANGE", { value: value[1] });
      }
      return true;
    }

    const dimensions = def.metadata.get("db.search.vector")?.dimensions;
    if (dimensions !== undefined && Array.isArray(value) && value.length !== dimensions) {
      return fail(ctx, "VECTOR_LENGTH", { expected: dimensions, actual: value.length });
    }

    // ── Nav field handling ──────────────────────────────────────────────────
    if (dbCtx.ownerFilled) {
      if (value === undefined && ownerProps.has(def)) return true;
      if (isNavRelation(def)) markOwnerProps(navTargetType(def), navElement(def));
      else if (ctx.path === "") markOwnerProps(def, def);
    }

    if (isNavRelation(def)) {
      // A store navigation is read by the store and never written: the one
      // refusal every write path, `validateRows`, db-client and forms share.
      if (def.metadata.has("db.rel.store")) {
        if (value === undefined) return true;
        const dot = ctx.path.lastIndexOf(".");
        return fail(ctx, "NAV_STORE_WRITE", { field: ctx.path.slice(dot + 1) });
      }
      const isTo = def.metadata.has("db.rel.to");
      const isFrom = def.metadata.has("db.rel.from");
      return handleNavField(ctx, def, value, dbCtx, isTo, isFrom, !isTo && !isFrom);
    }

    // ── Insert: a `@db.writable.update` field is never required nor validated ─
    // — its value is the insert's gate's: dropped or refused
    // before validation (a nested row's by its own table, after this
    // validation of the whole tree).
    if (dbCtx.mode === "insert" && !writableIn(def.metadata, "insert")) {
      return true;
    }

    // ── Replace: a field the write keeps as stored may be absent ────────────
    if (value === undefined && dbCtx.kept?.has(ctx.path)) return true;

    // ── Insert/Replace: accept undefined for auto-generated/defaulted fields ─
    // A union / tuple member is not the field: its annotations (a
    // `number.timestamp.created` member's `@db.default.now` in
    // `number.timestamp.created | string`) do not make the field
    // server-managed — only the prop's own do, and those of the one
    // non-`null` member of `T | null`, which is the column's type.
    if (
      value === undefined &&
      (dbCtx.mode === "insert" || dbCtx.mode === "replace") &&
      !complexItems.has(def)
    ) {
      const meta = def.metadata;
      const baseMeta = columnUnionBase(def)?.metadata;
      // A default below a tuple / union of several types is not filled.
      const defaulted = !(
        belowAmbiguous(dbCtx, ctx.path) ||
        // `ctx.root` needs @atscript/typescript >= 0.1.105 — skip the type check below that
        (ctx.root !== undefined && pathBelowAmbiguous(ctx.root, ctx.path))
      );
      const has = (key: keyof AtscriptMetadata) =>
        defaulted && (meta.has(key) || baseMeta?.has(key) === true);
      // Server-managed fields: defaulted columns (`@db.default.store`: filled
      // by the store, never by the SDK), the OCC version column
      // (adapter-initialised to 0 on insert, auto-bumped on every write),
      // derived columns (computed from the row; a payload value is dropped),
      // a view's `@db.compute` columns (a write through a `@db.view.writable`
      // view drops them — db-client validates against the served view) and,
      // in a replace, `@db.onUpdate.now` columns (set by the write),
      // `@db.onUpdate.inc` counters (0 on insert, incremented by the write) —
      // single source of truth for both the server validators and db-client.
      // The two `onUpdate` keys stay explicit (not `isServerStampedOnUpdate`):
      // `.now` is server-managed only in a replace and honours the defaulted /
      // union-base lookup, `.inc` always and on the prop's own metadata. A
      // `@db.writable.create` field is never required by a
      // replace: the stored value is kept.
      const serverManaged =
        isDefaultedOnInsert({ has }) ||
        (dbCtx.mode === "replace" && has("db.onUpdate.now")) ||
        meta.has("db.column.version") ||
        meta.has("db.compute") ||
        meta.has("db.onUpdate.inc") ||
        meta.has("db.column.derived") ||
        (dbCtx.mode === "replace" && !writableIn(meta, "update"));
      const hasFK = meta.has("db.rel.FK");
      // A keyless replace (`replaceMany(filter, data)`) picks its rows by the
      // filter: the payload need not name the row's own primary key.
      if (dbCtx.keyless && meta.has("meta.id") && !ctx.path.includes(".")) {
        return true;
      }

      if (serverManaged || hasFK) {
        // Default/FK fields optional in both modes, EXCEPT top-level PK in replace
        // (must identify the record). Nested nav children are effectively inserts,
        // and an embedded object's `@meta.id` is not the row's key.
        if (dbCtx.mode === "replace" && meta.has("meta.id") && !ctx.path.includes(".")) {
          return undefined;
        }
        return true;
      }
    }

    // ── Patch-only checks ───────────────────────────────────────────────────
    if (dbCtx.mode === "patch") {
      // A replaced object may leave out a required write-only field: its stored
      // value is kept, and the client that sends the patch cannot know it. (The
      // table refuses the patch when nothing is stored.)
      if (value === undefined && !def.optional && isOmittedWriteOnly(ctx.path, dbCtx, ctx.root)) {
        return true;
      }
      // Field operation handling ($inc / $dec / $mul)
      const fieldOp = getDbFieldOp(value);
      if (fieldOp) {
        // A derived column is computed from its JSON source — arithmetic on it
        // has nothing to write to (the source leaf is the thing to patch).
        if (def.metadata.has("db.column.derived")) {
          return fail(ctx, "FIELD_OP_ON_DERIVED");
        }
        // Context check first: @db.json, non-merge objects, nav field passthrough
        if (dbCtx.flatMap && !isFieldOpAllowed(ctx.path, dbCtx, ctx.root)) {
          return fail(ctx, "FIELD_OP_CONTEXT");
        }
        // Type check: field ops only make sense on numeric scalar fields
        const isNumeric =
          def.type.kind === "" && (def.type as { designType?: string }).designType === "number";
        if (!isNumeric) {
          return fail(ctx, "FIELD_OP_NOT_NUMERIC");
        }
        // NaN / ±Infinity would poison the stored value (IEEE arithmetic).
        const operand = fieldOp.value;
        if (!Number.isFinite(operand)) {
          // (the operand as text: params are JSON-safe, `NaN` is not)
          return fail(ctx, "FIELD_OP_NOT_FINITE", { operand: String(operand) });
        }
        if (def.metadata.has("expect.int") && !Number.isInteger(operand)) {
          return fail(ctx, "FIELD_OP_NOT_INTEGER", { operand });
        }
        // `$mul: 0` stores 0 in every row; any other result is checked by the
        // table, on the stored value (`opLimitsOf`).
        return fieldOp.op === "mul" && operand === 0 ? ctx.validateAnnotatedType(def, 0) : true;
      }

      // Top-level array patch handling
      if (def.type.kind === "array" && dbCtx.flatMap) {
        const at = pathTable(dbCtx, ctx.root, ctx.path);
        const flatEntry = at.flatMap.get(at.path);
        if (isInsideOpaque(at.flatMap, at.path)) {
          // A JSON or encrypted value, an array inside it included, is stored (and written) whole: array
          // operators have nothing to apply to — its own code, not a bare "Expected array".
          if (hasPatchOperator(value)) return fail(ctx, "ARRAY_OP_ON_JSON");
        } else if (flatEntry?.metadata?.has("db.__topLevelArray")) {
          return handleArrayPatch(
            ctx,
            def as TAtscriptAnnotatedType<TAtscriptTypeArray>,
            value,
            at.mergePaths.has(at.path),
          );
        }
      }
    }

    // ── All other fields: fallthrough to default validation ─────────────────
    return undefined;
  };
}

/**
 * Whether `path`, absent from a patch, is write-only ({@link writeOnlyPaths})
 * — in the table it belongs to, or in the element of a keyed array a
 * `$update` item changes.
 */
function isOmittedWriteOnly(
  path: string,
  dbCtx: DbValidationContext,
  root: TAtscriptAnnotatedType,
): boolean {
  if (!dbCtx.flatMap) return false;
  let at = path;
  let type: TAtscriptAnnotatedType | undefined = root;
  // Each step leads into a related table, then into an updated array element
  const table = pathTable(dbCtx, root, path);
  if (table.path !== path) {
    at = table.path;
    type = table.flatMap.get("");
  }
  const item = /^(.+?)\.\$update\[\d+\]\.(.+)$/.exec(at);
  if (item) {
    const array = table.flatMap.get(item[1]!);
    type = array?.type.kind === "array" ? (array.type as TAtscriptTypeArray).of : undefined;
    at = item[2]!;
  }
  return type !== undefined && writeOnlyPaths(type).has(at);
}

/**
 * Checks whether a field op is valid at `path`: not on a `@db.json` field
 * (read in the table the path belongs to, see {@link pathTable}), and every
 * proper prefix of the path is an object a patch reaches by its own path with
 * the merge strategy (`mergeStrategyPaths`; a path with an array / tuple index
 * is never one). Anywhere else the object is written whole, and the op would
 * be stored verbatim.
 *
 * Accepts below a navigation field (TO/FROM/VIA) — the nested data is
 * extracted and validated against its own table separately.
 */
function isFieldOpAllowed(
  path: string,
  dbCtx: DbValidationContext,
  root: TAtscriptAnnotatedType,
): boolean {
  const at = pathTable(dbCtx, root, path);
  if (at.flatMap.get(at.path)?.metadata.has("db.json")) return false;
  if (at.path !== path) return true; // below a navigation field
  let pos = path.length;
  while ((pos = path.lastIndexOf(".", pos - 1)) !== -1) {
    if (!at.mergePaths.has(path.slice(0, pos))) return false;
  }
  return true;
}

// ── Nav field handler ─────────────────────────────────────────────────────────

/**
 * Per validation context: the nesting depth of each nav path the validator
 * visited with a value — `undefined` once the chain ends: at a TO / STORE
 * nav, at a VIA nav whose entries only link (or unlink) existing rows, and
 * below them. The validator visits a nav before the navs nested in its data,
 * so a nav's nearest visited nav ancestor is known when it is reached.
 */
const navDepths = new WeakMap<DbValidationContext, Map<string, number | undefined>>();

/**
 * The depth of the nav at `path` (see {@link navDepths}): its nearest visited
 * nav ancestor's depth plus one for a nav that is a level (`counts`),
 * `undefined` for any other nav or below one. Any nesting depth is answered,
 * recursive chains included.
 */
function navDepth(dbCtx: DbValidationContext, path: string, counts: boolean): number | undefined {
  let depths = navDepths.get(dbCtx);
  if (!depths) navDepths.set(dbCtx, (depths = new Map()));
  const ancestor = findAncestorInSet(path, depths);
  const parent = ancestor === undefined ? 0 : depths.get(ancestor);
  const depth = counts && parent !== undefined ? parent + 1 : undefined;
  depths.set(path, depth);
  return depth;
}

/**
 * The entries of `@db.rel.via` value `value` that write a target row
 * ({@link viaEntryWrite}), each with its index in its list. The lists are
 * those the nested writer applies: an insert's array (`insert`), a replace's
 * (`replace` — a patch's plain array, which validation refuses, reads the
 * same), a patch's operator lists; anything else writes no entry. An entry
 * that is not an object links nothing: it counts as writing one (and
 * validation refuses it).
 */
function viaRowEntries(
  value: unknown,
  mode: DbValidationContext["mode"],
  targetPK: readonly string[],
): Array<[number, unknown]> {
  const lists: Array<[TViaEntryOp, unknown]> = Array.isArray(value)
    ? [[mode === "insert" ? "insert" : "replace", value]]
    : mode === "patch" && isPatchOperatorObject(value)
      ? VIA_ENTRY_OPS.map((op) => [op, value[`$${op}`]])
      : [];
  const rows: Array<[number, unknown]> = [];
  for (const [op, entries] of lists) {
    if (!Array.isArray(entries)) continue;
    entries.forEach((entry, i) => {
      if (!isPlainObject(entry) || viaEntryWrite(op, entry, targetPK)) rows.push([i, entry]);
    });
  }
  return rows;
}

function handleNavField(
  ctx: TValidatorPluginContext,
  def: TAtscriptAnnotatedType,
  value: unknown,
  dbCtx: DbValidationContext,
  isTo: boolean,
  isFrom: boolean,
  isVia: boolean,
): boolean | undefined {
  const dotIdx = ctx.path.lastIndexOf(".");
  const fieldName = dotIdx === -1 ? ctx.path : ctx.path.slice(dotIdx + 1);

  // Null nav prop is always an error
  if (value === null) {
    return fail(ctx, "NAV_NULL", { field: fieldName });
  }

  // Absent nav prop is always OK (nav fields are optional)
  if (value === undefined) {
    return true;
  }

  // Enforce @db.depth.limit on nav chains uniformly across
  // insert/replace/patch: a FROM nav is a level, a VIA nav when one of its
  // entries creates or changes a target row (entries linking existing rows by
  // key only are not), a TO nav for a client's payload (`countToLevels`).
  // Throws DepthLimitExceededError (a DbError → HTTP 400 via moost-db).
  const limit = dbCtx.depthLimit;
  let depth: number | undefined;
  let viaRows: Array<[number, unknown]> = [];
  if (limit !== undefined) {
    if (isVia) viaRows = viaRowEntries(value, dbCtx.mode, dbCtx.viaTargetKeys?.(def) ?? []);
    const level = isFrom || viaRows.length > 0 || (isTo && dbCtx.countToLevels === true);
    depth = navDepth(dbCtx, ctx.path, level);
    if (depth !== undefined && depth > limit) {
      throw new DepthLimitExceededError(dotPathToBracket(ctx.path), limit, depth);
    }
  }

  // Patch mode: FROM/VIA require explicit patch operator object
  if (dbCtx.mode === "patch") {
    if (isFrom || isVia) {
      // Patch operator object → validate operators against array element type
      if (isPatchOperatorObject(value)) {
        return validateNavPatchOps(ctx, def, value, fieldName);
      }
      // Plain arrays and anything else → reject (require explicit operator)
      return fail(ctx, "NAV_PATCH_PLAIN_VALUE", {
        relation: isFrom ? "1:N" : "M:N",
        field: fieldName,
      });
    }
    // TO in patch: fall through → validates nested data with deep partial
  }

  // VIA items can be references (ID only) or new objects — validated by
  // their own table. Where the depth gate counts this level, the entries that
  // write a row are validated here as rows, like FROM children: the levels
  // below them are counted too. Link-only entries are not.
  if (isVia) {
    if (def.type.kind !== "array") return true;
    // Only an array is written: anything else is validated as the array it
    // must be (`TYPE_ARRAY`), never dropped.
    if (!Array.isArray(value)) return undefined;
    if (depth === undefined) return true;
    const element = (def.type as TAtscriptTypeArray).of;
    for (const [i, entry] of viaRows) {
      if (!validateAt(ctx, String(i), element, entry)) return false;
    }
    return true;
  }

  // TO and FROM with present nav data: fall through → validator
  // recurses into the nav field's target type naturally
  return undefined;
}

/**
 * Validates patch operator values against the nav field's target array type.
 * Each operator's items are validated against the element type.
 */
function validateNavPatchOps(
  ctx: TValidatorPluginContext,
  def: TAtscriptAnnotatedType,
  ops: Record<string, unknown>,
  fieldName: string,
): boolean {
  // Nav fields with relations should have array type
  if (def.type.kind !== "array") {
    return fail(ctx, "NAV_PATCH_NOT_ARRAY", { field: fieldName });
  }

  const arrayDef = def as TAtscriptAnnotatedType<TAtscriptTypeArray>;

  // $replace / $insert / $upsert → validate as full array
  for (const op of ["$replace", "$insert", "$upsert"] as const) {
    if (ops[op] !== undefined) {
      if (!ctx.validateAnnotatedType(arrayDef, ops[op])) {
        return false;
      }
    }
  }

  // $update / $remove → validate each item as element type
  // Nav field $update is always partial — execution calls targetTable.bulkUpdate which is partial
  for (const op of ["$update", "$remove"] as const) {
    if (ops[op] !== undefined) {
      if (!validatePartialItems(ctx, arrayDef, ops[op], op, true)) {
        return false;
      }
    }
  }

  return true;
}

// ── Array patch handler ───────────────────────────────────────────────────────

/**
 * Handles patch‑mode validation for top‑level embedded arrays.
 *
 * When the incoming value is:
 * - A plain array → falls through to default array validation ($replace semantics)
 * - A patch operator object → validates each operator's payload individually
 *
 * `isMerge`: the array's `@db.patch.strategy "merge"` applies (`$update`
 * items are partial).
 */
function handleArrayPatch(
  ctx: TValidatorPluginContext,
  def: TAtscriptAnnotatedType<TAtscriptTypeArray>,
  value: unknown,
  isMerge: boolean,
): boolean | undefined {
  // Plain array → treat as $replace, fall through to default validation
  if (Array.isArray(value)) {
    return undefined;
  }

  // Not an object at all → fall through (default validation will report the error)
  if (typeof value !== "object" || value === null) {
    return undefined;
  }

  const ops = value as Record<string, unknown>;
  const keys = Object.keys(ops);

  // No keys or non-patch keys → fall through to default validation
  if (keys.length === 0 || !keys.every((k) => PATCH_OPS.has(k))) {
    // Check if any keys look like patch ops mixed with unknown keys
    const hasPatchOps = keys.some((k) => PATCH_OPS.has(k));
    if (hasPatchOps) {
      return fail(ctx, "PATCH_UNKNOWN_OPERATOR", {
        operators: keys.filter((k) => !PATCH_OPS.has(k)),
      });
    }
    return undefined;
  }

  // $replace / $insert / $upsert → validate as full array
  for (const op of ["$replace", "$insert", "$upsert"] as const) {
    if (ops[op] !== undefined) {
      if (!ctx.validateAnnotatedType(def, ops[op])) {
        return false;
      }
    }
  }

  // $update / $remove → validate each item (element type, key fields required)
  for (const op of ["$update", "$remove"] as const) {
    if (ops[op] !== undefined) {
      if (!validatePartialItems(ctx, def, ops[op], op, isMerge)) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Validates `$update` / `$remove` items.
 *
 * Each item must be an object. For object arrays with `@expect.array.key` fields,
 * key properties are required and non‑key properties are validated but optional.
 * For primitive arrays, items are validated directly against the element type.
 */
function validatePartialItems(
  ctx: TValidatorPluginContext,
  arrayDef: TAtscriptAnnotatedType<TAtscriptTypeArray>,
  items: unknown,
  op: "$update" | "$remove",
  isMerge?: boolean,
): boolean {
  if (!Array.isArray(items)) {
    return fail(ctx, "PATCH_OPERAND_NOT_ARRAY", { op });
  }

  const elementDef = arrayDef.type.of;

  // Primitive arrays — validate each item against the element type (not the
  // array type: array-level constraints such as `@expect.minLength` describe
  // the stored array, not the operator payload).
  if (elementDef.type.kind !== "object") {
    for (let i = 0; i < items.length; i++) {
      if (!validateAt(ctx, `${op}[${i}]`, elementDef, items[i])) {
        return false;
      }
    }
    return true;
  }

  // Object arrays — validate with key awareness
  const keyProps = getKeyProps(arrayDef);

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return fail(ctx, "PATCH_ITEM_NOT_OBJECT", { op, index: i });
    }
    const rec = item as Record<string, unknown>;

    // Validate key fields are present (required for identification)
    if (keyProps.size > 0) {
      for (const kp of keyProps) {
        if (rec[kp] === undefined || rec[kp] === null) {
          return fail(ctx, "PATCH_KEY_REQUIRED", { op, index: i, field: kp });
        }
      }
    }

    // Validate each provided (known) property against its type. Going through
    // the validator's own object walk (instead of calling validateAnnotatedType
    // per prop) keeps the plain-array semantics — optional props accept
    // null/undefined, plugins run per prop — and reports errors at the item
    // prop path (`items.$update[0].qty`).
    const objType = elementDef.type as TAtscriptTypeObject;
    let provided: Map<string, TAtscriptAnnotatedType> | undefined;
    let providedValue: Record<string, unknown> | undefined;
    for (const key of Object.keys(rec)) {
      const propDef = objType.props.get(key);
      if (propDef) {
        (provided ??= new Map()).set(key, propDef);
        (providedValue ??= {})[key] = rec[key];
      }
    }
    if (provided) {
      const itemDef = createAnnotatedTypeNode(
        { kind: "object", props: provided, propsPatterns: [], tags: objType.tags },
        elementDef.metadata,
      );
      if (!validateAt(ctx, `${op}[${i}]`, itemDef, providedValue)) {
        return false;
      }
    }

    // For $update with replace strategy: all non-optional fields are required
    // (a phantom prop holds no data, so it is never asked for)
    // (…nor a write-only one: the stored value stays)
    if (op === "$update" && isMerge !== true) {
      const writeOnly = writeOnlyPaths(elementDef);
      for (const [propName, propDef] of objType.props) {
        if (
          !propDef.optional &&
          !writeOnly.has(propName) &&
          !isPhantomType(propDef) &&
          !keyProps.has(propName) &&
          rec[propName] === undefined
        ) {
          return fail(ctx, "PATCH_FIELD_REQUIRED", { op, index: i, field: propName });
        }
      }
    }
  }

  return true;
}

/**
 * Validates `value` against `def` as if it sat under `segment` of the current
 * path (`<path>.<segment>`), through the validator's full `validateSafe` walk
 * (optional/null shortcut, `replace`, plugins). The plugin context has no
 * public path push, so the value is wrapped in a single-prop object.
 */
function validateAt(
  ctx: TValidatorPluginContext,
  segment: string,
  def: TAtscriptAnnotatedType,
  value: unknown,
): boolean {
  const wrapper = createAnnotatedTypeNode(
    {
      kind: "object",
      props: new Map([[segment, def]]),
      propsPatterns: [],
      tags: new Set(),
    },
    new Map() as TMetadataMap<AtscriptMetadata>,
  );
  return ctx.validateAnnotatedType(wrapper, { [segment]: value });
}

// ── Path helpers ──────────────────────────────────────────────────────────────

/**
 * Converts dot-notation array-index paths to bracket notation:
 * `"children.0.grandchildren.1.foo"` → `"children[0].grandchildren[1].foo"`.
 */
function dotPathToBracket(path: string): string {
  return path.replace(/\.(\d+)/g, "[$1]");
}
