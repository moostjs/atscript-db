// oxlint-disable max-lines
// oxlint-disable max-depth
import {
  isPhantomType,
  type TAtscriptAnnotatedType,
  type TAtscriptTypeArray,
  type TValidatorOptions,
  type Validator,
} from "@atscript/typescript/utils";
import { getKeyProps, getDbFieldOp, isPlainObject, storedObjectType } from "@atscript/db";
import type { TFieldOps } from "@atscript/db";
import { writeOnlyPaths } from "@atscript/db/validator";
import { type Document, type Filter, type UpdateFilter, type UpdateOptions } from "mongodb";
import { joinPath } from "./path-utils";

/**
 * `items` of an array operator as an aggregation operand. Always a
 * `$literal`: the items are data, and an aggregation expression would read a
 * `$`-prefixed string in them as a field path — storing another field's
 * value, a secret one included, where the string was sent.
 */
const literal = (items: unknown[]): Document => ({ $literal: items });

/**
 * True when a user value contains a `$`-prefixed string or object key — the
 * shapes aggregation `$set` would evaluate as field paths / operators instead
 * of treating as literal data. Caller must wrap such values in `{ $literal }`.
 */
function containsAggregationExpr(v: unknown): boolean {
  if (typeof v === "string") return v.startsWith("$");
  if (Array.isArray(v)) return v.some(containsAggregationExpr);
  if (v !== null && typeof v === "object") {
    for (const k of Object.keys(v)) {
      if (k.startsWith("$")) return true;
      if (containsAggregationExpr((v as Record<string, unknown>)[k])) return true;
    }
  }
  return false;
}

/**
 * Whether `value` holds a plain object at any depth. Only then can BSON
 * equality (`$in` / `$eq`, which follows stored property order) differ from
 * the comparison of the other adapters, which ignores property order.
 */
function holdsObject(value: unknown): boolean {
  return Array.isArray(value) ? value.some(holdsObject) : isPlainObject(value);
}

/**
 * The form two operator items are the same by: JSON text with every object's
 * keys sorted (as `stableJson` writes it) — what the other adapters compare
 * elements without key props by — except that a value JSON cannot represent
 * (an `ObjectId`, a `Date`, …) keeps its BSON type, as `$in` / `$eq` compare
 * it: an `ObjectId` never equals its hex string, nor a `Date` its ISO text.
 */
function itemForm(item: unknown): string {
  // `this[key]` is the value before `toJSON`, which turns those into strings
  return JSON.stringify([item], function (this: Record<string, unknown>, key, value: unknown) {
    const raw = this[key];
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && !isPlainObject(raw)) {
      return `\u0000${raw.constructor?.name}:${JSON.stringify(value)}`;
    }
    // keys sorted, as `stableJson` sorts them; the nested values stay raw
    return isPlainObject(value)
      ? Object.fromEntries(
          Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : value;
  });
}

/**
 * `items` without those the same as an earlier one ({@link itemForm}) — what
 * an operator that skips repeated items drops before it reaches the server.
 */
function distinctItems(items: unknown[]): unknown[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const form = itemForm(item);
    if (seen.has(form)) return false;
    seen.add(form);
    return true;
  });
}

const allOf = (checks: Document[]): Document =>
  checks.length === 1 ? checks[0]! : { $and: checks };

const anyOf = (checks: Document[]): Document =>
  checks.length === 1 ? checks[0]! : { $or: checks };

/** Whether a nested field is no part of the stored object. */
const isUnstored = ({ metadata }: TAtscriptAnnotatedType): boolean =>
  metadata?.has("db.ignore") || metadata?.has("db.compute.host");

/** Whether a property name can follow a variable in a field path (`$$el.<name>`). */
const isPathSegment = (name: string): boolean =>
  name !== "" && !name.includes(".") && !name.startsWith("$") && !name.includes("\0");

/**
 * Appends to `checks` aggregation conditions that all hold exactly when the
 * value of `expr` equals `item` the way the other adapters compare elements
 * without key props: an object whatever the order of its properties, at
 * every depth; an array element by element, in order; a scalar as BSON
 * compares it; a missing property is not `null`. The conditions follow the
 * item's structure — stored structure deeper than the item cannot equal it —
 * and each one is safe to evaluate on any stored value.
 *
 * `depth` names the variables a nested array element is bound to (`v0`,
 * `v1`, … from the outside in). Item values are `$literal`s.
 */
function equalityChecks(
  expr: string | Document,
  item: unknown,
  depth: number,
  checks: Document[] = [],
): Document[] {
  // `stableJson` writes `undefined` in an array as `null`
  if (item === null || item === undefined) {
    checks.push({ $eq: [{ $type: expr }, "null"] });
  } else if (!holdsObject(item)) {
    checks.push({ $eq: [expr, { $literal: item }] });
  } else if (typeof expr !== "string") {
    // An array element or `$getField` result is read more than once below
    const name = `v${depth}`;
    checks.push({
      $let: { vars: { [name]: expr }, in: allOf(equalityChecks(`$$${name}`, item, depth + 1)) },
    });
  } else if (Array.isArray(item)) {
    const elements = item.flatMap((el, i) =>
      equalityChecks({ $arrayElemAt: [expr, i] }, el, depth),
    );
    checks.push({
      $cond: [
        { $isArray: expr },
        allOf([{ $eq: [{ $size: expr }, item.length] }, ...elements]),
        false,
      ],
    });
  } else {
    // `stableJson` leaves out an `undefined` property
    const entries = Object.entries(item).filter(([, v]) => v !== undefined);
    const isObject = { $eq: [{ $type: expr }, "object"] };
    checks.push({
      $eq: [{ $cond: [isObject, { $size: { $objectToArray: expr } }, -1] }, entries.length],
    });
    for (const [name, value] of entries) {
      if (isPathSegment(name)) {
        equalityChecks(`${expr}.${name}`, value, depth, checks);
      } else {
        // A name a field path cannot spell (MongoDB 5.0+, as is storing one)
        const field = { $getField: { field: { $literal: name }, input: expr } };
        checks.push({ $cond: [isObject, allOf(equalityChecks(field, value, depth)), false] });
      }
    }
  }
  return checks;
}

/** Condition: the value of `expr` equals `item` (see {@link equalityChecks}). */
function equalsItem(expr: string, item: unknown): Document {
  return allOf(equalityChecks(expr, item, 0));
}

/**
 * Condition: array `arr` has an element equal to `item` — BSON `$in` when
 * the item holds no object (it is exact then), else {@link equalsItem}.
 */
function holdsItem(arr: string, item: unknown): Document {
  return holdsObject(item)
    ? { $anyElementTrue: { $map: { input: arr, as: "el", in: equalsItem("$$el", item) } } }
    : { $in: [{ $literal: item }, arr] };
}

/**
 * The fields of the stored object `el` that `item`, which takes its place,
 * leaves out and a client never reads back — the write-only `paths` below
 * `prefix` ({@link writeOnlyPaths}) — as an object to merge over `item`.
 * An explicit `null` in the item stays.
 */
function omittedWriteOnly(
  el: string,
  item: string,
  paths: ReadonlySet<string>,
  prefix = "",
): Document {
  const fields: Document = {};
  for (const path of paths) {
    if (!path.startsWith(prefix) || path.includes(".", prefix.length)) continue;
    const key = path.slice(prefix.length);
    const stored = `${el}.${key}`;
    const sent = `${item}.${key}`;
    const isObject = (value: string): Document => ({ $eq: [{ $type: value }, "object"] });
    const holds = [...paths].some((p) => p.startsWith(`${path}.`));
    fields[key] = {
      $cond: [
        { $eq: [{ $type: sent }, "missing"] },
        stored,
        holds
          ? {
              $cond: [
                { $and: [isObject(stored), isObject(sent)] },
                { $mergeObjects: [sent, omittedWriteOnly(stored, sent, paths, `${path}.`)] },
                "$$REMOVE",
              ],
            }
          : "$$REMOVE",
      ],
    };
  }
  return fields;
}

/**
 * Context interface for CollectionPatcher.
 * Decouples the patcher from AsCollection, allowing MongoAdapter to provide this.
 */
export interface TCollectionPatcherContext {
  flatMap: Map<string, TAtscriptAnnotatedType>;
  /** The document paths whose merge strategy applies (`TableMetadata.mergePaths`). */
  mergePaths: ReadonlySet<string>;
  /** The write-only document paths (`writeOnlyPaths`): a patch that omits one keeps its stored value. */
  writeOnly: ReadonlySet<string>;
  prepareId(id: any): any;
  createValidator(opts?: Partial<TValidatorOptions>): Validator<any>;
}

/**
 * A field's current value in an aggregation pipeline update — a missing field
 * counts as `0`, like the `$inc` / `$mul` update operators (the pipeline
 * `$add` / `$multiply` would yield `null`) — so a document written before an
 * `@db.onUpdate.inc` counter existed starts counting.
 */
function fieldOpCurrent(field: string): Document {
  return { $ifNull: [`$${field}`, 0] };
}

/** Aggregation expression adding `by` to `field` (an `$inc` in a pipeline update). */
export function incExpr(field: string, by: number): Document {
  return { $add: [fieldOpCurrent(field), by] };
}

/** Aggregation expression multiplying `field` by `by` (a `$mul` in a pipeline update). */
export function mulExpr(field: string, by: number): Document {
  return { $multiply: [fieldOpCurrent(field), by] };
}

/**
 * CollectionPatcher is a small helper that converts a *patch payload* produced
 * by Atscript into a shape that the official MongoDB driver understands – a
 * triple of `(filter, update, options)` to be fed to `collection.updateOne()`.
 *
 * Supported high‑level operations for *top‑level arrays* (see the attached
 * spreadsheet in the chat):
 *
 * | Payload field | Pipeline expression        | Purpose                                              |
 * |---------------|----------------------------|------------------------------------------------------|
 * | `$replace`    | `$literal`                 | Replace the whole array (stands alone).              |
 * | `$insert`     | `$concatArrays`, `$reduce` | Append; a stored key / unique value is skipped.      |
 * | `$upsert`     | `$reduce` + `$map`         | Change the element of a *key* in place, or append.   |
 * | `$update`     | `$reduce` + `$map`         | Change the elements matched by *key*.                |
 * | `$remove`     | `$filter`                  | Remove by value or by *key*.                         |
 *
 * The result is the array the read-modify-write of the other adapters gives
 * (`resolveArrayOps` in `@atscript/db`).
 *
 * The class walks through the incoming payload, detects which of the above
 * operations applies to each top‑level array and builds the corresponding
 * MongoDB update document. Primitive fields are flattened into a regular
 * `$set` map.
 */
export class CollectionPatcher {
  constructor(
    private collection: TCollectionPatcherContext,
    private payload: any,
    private ops?: TFieldOps,
  ) {}

  static getKeyProps = getKeyProps;

  /**
   * Internal accumulator: filter passed to `updateOne()`.
   * Filled only with the `_id` field right now.
   */
  private filterObj = {} as Filter<any>;

  /** MongoDB *update* document being built. */
  private updatePipeline = [] as Document[];

  /** Current `$set` stage being populated. */
  private currentSetStage: Document | null = null;

  /** Additional *options* (mainly `arrayFilters`). */
  private optionsObj = {} as UpdateOptions;

  /**
   * Entry point – walk the payload, build `filter`, `update` and `options`.
   *
   * @returns Helper object exposing both individual parts and
   *          a `.toArgs()` convenience callback.
   */
  public preparePatch() {
    this.filterObj = {
      _id: this.collection.prepareId(this.payload._id),
    };
    const { updateFilter, updateOptions } = this.prepareUpdate();
    return {
      toArgs: (): [Filter<any>, UpdateFilter<any> | Document[], UpdateOptions] => [
        this.filterObj,
        updateFilter,
        updateOptions,
      ],
      filter: this.filterObj,
      updateFilter,
      updateOptions,
    };
  }

  /**
   * The update half of {@link preparePatch}: the pipeline and its options,
   * without the `_id` filter — for a caller that targets the document by a
   * filter of its own (the adapter's patch paths).
   */
  public prepareUpdate(): { updateFilter: Document[]; updateOptions: UpdateOptions } {
    this.flattenPayload(this.payload);
    // Apply pre-separated field ops as aggregation expressions
    if (this.ops?.inc) {
      for (const key in this.ops.inc) {
        this._set(key, this._fieldOpExpr(key, "inc", this.ops.inc[key]!));
      }
    }
    if (this.ops?.mul) {
      for (const key in this.ops.mul) {
        this._set(key, this._fieldOpExpr(key, "mul", this.ops.mul[key]!));
      }
    }
    return { updateFilter: this.updatePipeline, updateOptions: this.optionsObj };
  }

  // ---------------------------------------------------------------------------
  //  Internals
  // ---------------------------------------------------------------------------

  /** Aggregation expression of an `$inc` / `$mul` field op (see {@link fieldOpCurrent}). */
  private _fieldOpExpr(key: string, op: "inc" | "mul", value: number): Document {
    return op === "inc" ? incExpr(key, value) : mulExpr(key, value);
  }

  /**
   * Helper – lazily create `$set` section and assign *key* → *value*.
   *
   * @param key Fully‑qualified dotted path
   * @param val Value to be written
   * @private
   */
  private _set(key: string, val: any) {
    if (this.currentSetStage && !(key in this.currentSetStage.$set)) {
      this.currentSetStage.$set[key] = val;
      return;
    }
    // Key collision or no current stage — start a new $set stage
    this.currentSetStage = { $set: { [key]: val } };
    this.updatePipeline.push(this.currentSetStage);
  }

  /**
   * Set a leaf, lifting an `$inc`/`$mul` field op into an aggregation expression if present.
   * `type`: the field's type, when known.
   */
  private _setLeaf(key: string, value: unknown, type?: TAtscriptAnnotatedType) {
    const fieldOp = getDbFieldOp(value);
    if (fieldOp) {
      this._set(key, this._fieldOpExpr(key, fieldOp.op, fieldOp.value));
    } else if (containsAggregationExpr(value) || replacesWhole(value, type)) {
      // Aggregation `$set` would read `$`-prefixed strings as field paths and
      // drop the target when the path is missing (e.g. password hashes), and
      // MERGES an object into the stored one.
      this._set(key, { $literal: value });
    } else {
      this._set(key, value);
    }
  }

  /**
   * Recursively walk through the patch *payload* and convert it into `$set`/…
   * statements. Top‑level arrays are delegated to {@link parseArrayPatch}.
   *
   * @param payload Current payload chunk
   * @param prefix  Dotted path accumulated so far
   * @private
   */
  private flattenPayload(payload: any, prefix = ""): UpdateFilter<any> {
    const evalKey = (k: string) => joinPath(prefix, k);
    for (const [_key, value] of Object.entries(payload)) {
      const key = evalKey(_key);
      const flatType = this.collection.flatMap.get(key);
      const topLevelArray = flatType?.metadata?.get("db.__topLevelArray") as boolean | undefined;
      const isObjectValue = typeof value === "object" && value !== null && !Array.isArray(value);
      if (
        isObjectValue &&
        topLevelArray &&
        !flatType?.metadata?.has("db.json") &&
        !isGeoJsonPoint(value)
      ) {
        this.parseArrayPatch(key, value, flatType!);
      } else if (isObjectValue && this.collection.mergePaths.has(key)) {
        this.flattenPayload(value, key);
      } else if (
        isObjectValue &&
        storedObjectType(flatType) &&
        !flatType!.metadata?.has("db.json")
      ) {
        this._flattenReplaceObject(value as Record<string, unknown>, key, flatType!);
      } else if (key !== "_id") {
        this._setLeaf(key, value, flatType);
      }
    }
    return this.updatePipeline;
  }

  /**
   * Walk the schema's props for a replace-strategy nested object (a `T | null`
   * one included, `storedObjectType`) so omitted optional children become
   * explicit nulls (parity with SQL `column = NULL`) — a write-only one keeps
   * its stored value. Required-missing leaves are caught earlier by the
   * strict validator. An unstored child ({@link isUnstored}) is not written.
   */
  private _flattenReplaceObject(
    value: Record<string, unknown>,
    prefix: string,
    flatType: TAtscriptAnnotatedType,
  ): void {
    for (const [propKey, propType] of storedObjectType(flatType)!.type.props) {
      if (isPhantomType(propType) || isUnstored(propType)) continue;
      const childKey = `${prefix}.${propKey}`;
      const childValue = value[propKey];
      if (childValue === undefined) {
        if (propType.optional === true && !this.collection.writeOnly.has(childKey)) {
          this._set(childKey, null);
        }
        continue;
      }
      const childIsObject =
        typeof childValue === "object" && childValue !== null && !Array.isArray(childValue);
      const propIsJson = propType.metadata?.has("db.json");
      // An array operator on an array of this object (applied, not stored as
      // the field's value)
      const childFlatType = this.collection.flatMap.get(childKey);
      if (
        childIsObject &&
        !propIsJson &&
        childFlatType?.metadata?.get("db.__topLevelArray") &&
        !isGeoJsonPoint(childValue)
      ) {
        this.parseArrayPatch(childKey, childValue, childFlatType);
        continue;
      }
      if (childIsObject && this.collection.mergePaths.has(childKey)) {
        this.flattenPayload(childValue, childKey);
        continue;
      }
      if (childIsObject && storedObjectType(propType) && !propIsJson) {
        this._flattenReplaceObject(childValue as Record<string, unknown>, childKey, propType);
        continue;
      }
      this._setLeaf(childKey, childValue, propType);
    }
  }

  /**
   * Dispatch a *single* array patch. Exactly one of `$replace`, `$insert`,
   * `$upsert`, `$update`, `$remove` must be present – otherwise we throw.
   *
   * @param key   Dotted path to the array field
   * @param value Payload slice for that field
   * @private
   */
  private parseArrayPatch(key: string, value: any, flatType: TAtscriptAnnotatedType) {
    const toRemove = value.$remove as any[] | undefined;
    const toReplace = value.$replace as any[] | undefined;
    const toInsert = value.$insert as any[] | undefined;
    const toUpsert = value.$upsert as any[] | undefined;
    const toUpdate = value.$update as any[] | undefined;

    const keyProps =
      flatType.type.kind === "array"
        ? getKeyProps(flatType as TAtscriptAnnotatedType<TAtscriptTypeArray>)
        : new Set<string>();
    const keys = keyProps.size > 0 ? [...keyProps] : [];

    // `$replace` stands alone, as on the other adapters (the other operators
    // are not applied to the new array)
    if (toReplace !== undefined) {
      this._replace(key, toReplace);
      return;
    }
    // The documented order, as the read-modify-write of the other adapters
    // applies them: remove → update → upsert → insert
    this._remove(key, toRemove, keys, flatType);
    const changed = this._changedElement(key, flatType);
    this._update(key, toUpdate, keys, changed);
    this._upsert(key, toUpsert, keys, changed);
    this._insert(key, toInsert, keys, flatType);
  }

  /**
   * The element that takes the place of the stored `$$el` when the item
   * `$$this` names it by key: the item, or the element with the item merged
   * into it (one level deep). A write-only field the item leaves out keeps
   * its stored value either way.
   */
  private _changedElement(key: string, flatType: TAtscriptAnnotatedType): string | Document {
    const next = this.collection.mergePaths.has(key)
      ? { $mergeObjects: ["$$el", "$$this"] }
      : "$$this";
    const paths =
      flatType.type.kind === "array"
        ? writeOnlyPaths((flatType as TAtscriptAnnotatedType<TAtscriptTypeArray>).type.of)
        : undefined;
    return paths?.size
      ? { $mergeObjects: [next, omittedWriteOnly("$$el", "$$this", paths)] }
      : next;
  }

  /**
   * Build an *aggregation‐expression* that checks equality by **all** keys in
   * `keys`.  Example output for keys `["id", "lang"]` and bases `a`, `b`:
   * ```json
   * { "$and": [ { "$eq": ["$$a.id", "$$b.id"] }, { "$eq": ["$$a.lang", "$$b.lang"] } ] }
   * ```
   *
   * @param keys  Ordered list of key property names
   * @param left  Base token for *left* expression (e.g. `"$$el"`)
   * @param right Base token for *right* expression (e.g. `"$$this"`)
   */
  private _keysEqual(keys: string[], left: string, right: string): any {
    const eqs = keys.map((k) => ({ $eq: [`${left}.${k}`, `${right}.${k}`] }));
    return eqs.length === 1 ? eqs[0] : { $and: eqs };
  }

  // ---------------------------------------------------------------------------
  //  Individual MongoDB operators – each method adds a chunk to `updateObj`.
  // ---------------------------------------------------------------------------

  /**
   * `$replace` – overwrite the entire array with `input`.
   *
   * @param key   Dotted path to the array
   * @param input New array value (may be `undefined`)
   * @private
   */
  private _replace(key: string, input: any[] | undefined) {
    if (input) {
      this._set(key, literal(input));
    }
  }

  /**
   * `cond` whether an element of `$$value` (the array being built inside a
   * `$reduce`) has the key(s) of `$$this` (the current item).
   */
  private _keyStored(keys: string[]): Document {
    return {
      $anyElementTrue: {
        $map: { input: "$$value", as: "el", in: this._keysEqual(keys, "$$el", "$$this") },
      },
    };
  }

  /**
   * Items applied one after another: each is appended to the array built so
   * far unless `stored` holds for it — then `whenStored` (default: the
   * array as it is) is the result.
   */
  private _appendUnless(
    key: string,
    input: any[],
    stored: Document,
    whenStored: unknown = "$$value",
  ): void {
    this._set(key, {
      $reduce: {
        input: literal(input),
        initialValue: { $ifNull: [`$${key}`, []] },
        in: { $cond: [stored, whenStored, { $concatArrays: ["$$value", ["$$this"]] }] },
      },
    });
  }

  /**
   * Key-less `$upsert` / unique `$insert`: each item is appended, as sent and
   * in the order sent, unless a stored element or an earlier item equals it.
   * One rule for every item: an item that holds an object
   * equals whatever the order of the objects' properties, as on the other
   * adapters (not BSON equality, which follows stored property order); a
   * scalar as BSON compares it, so an `ObjectId` never equals its hex string
   * (see {@link itemForm}).
   * Stored elements stay as they are.
   */
  private _appendAbsent(key: string, input: unknown[]): void {
    if (!input.some(holdsObject)) {
      // Scalars only: BSON `$in` against the stored and the earlier items
      this._appendUnless(key, input, { $in: ["$$this", "$$value"] });
      return;
    }
    // An item the same as an earlier one is dropped here, so each remaining
    // item is checked against the stored array only
    const added = distinctItems(input).map((item) => ({
      $cond: [holdsItem("$$arr", item), [], literal([item])],
    }));
    this._set(key, {
      $let: {
        vars: { arr: { $ifNull: [`$${key}`, []] } },
        in: { $concatArrays: ["$$arr", ...added] },
      },
    });
  }

  /**
   * `$insert` — what the read-modify-write of the other adapters does:
   * - keyed  → append, skipping an item whose key is already stored
   * - unique → append, skipping an item equal to a stored one
   * - else   → append every item
   */
  private _insert(
    key: string,
    input: any[] | undefined,
    keys: string[],
    flatType: TAtscriptAnnotatedType,
  ) {
    if (!input?.length) {
      return;
    }

    if (keys.length > 0) {
      this._appendUnless(key, input, this._keyStored(keys));
    } else if (flatType.metadata?.has("expect.array.uniqueItems")) {
      this._appendAbsent(key, input);
    } else {
      this._set(key, {
        $concatArrays: [{ $ifNull: [`$${key}`, []] }, literal(input)],
      });
    }
  }

  /**
   * `$upsert` — as on the other adapters:
   * - keyed    → replace / merge into the element(s) of that key in place,
   *              or append when none has it
   * - key-less → append unless an equal element is stored
   */
  private _upsert(
    key: string,
    input: any[] | undefined,
    keys: string[],
    changed: string | Document,
  ) {
    if (!input?.length) {
      return;
    }

    if (keys.length === 0) {
      this._appendAbsent(key, input);
      return;
    }

    this._appendUnless(key, input, this._keyStored(keys), {
      $map: {
        input: "$$value",
        as: "el",
        in: { $cond: [this._keysEqual(keys, "$$el", "$$this"), changed, "$$el"] },
      },
    });
  }

  /**
   * `$update`
   * - keyed       → map array and merge / replace matching element(s)
   * - non-keyed   → nothing: there is no key to find an element by (as on
   *   every other adapter)
   */
  private _update(
    key: string,
    input: any[] | undefined,
    keys: string[],
    changed: string | Document,
  ) {
    if (!input?.length || keys.length === 0) {
      return;
    }

    // sequentially apply each patch item
    this._set(key, {
      $reduce: {
        input: literal(input),
        initialValue: { $ifNull: [`$${key}`, []] },
        in: {
          $map: {
            input: "$$value",
            as: "el",
            in: { $cond: [this._keysEqual(keys, "$$el", "$$this"), changed, "$$el"] },
          },
        },
      },
    });
  }

  /**
   * `$remove`
   * - keyed    → filter out any element whose key set matches a payload item
   * - key-less → filter out every element equal to a payload item
   */
  private _remove(
    key: string,
    input: any[] | undefined,
    keys: string[],
    _flatType: TAtscriptAnnotatedType,
  ) {
    if (!input?.length) {
      return;
    }

    const stored = { $ifNull: [`$${key}`, []] };
    if (keys.length > 0) {
      this._set(key, {
        $let: {
          vars: { rem: literal(input) },
          in: {
            $filter: {
              input: stored,
              as: "el",
              cond: {
                $not: {
                  $anyElementTrue: {
                    $map: {
                      input: "$$rem",
                      as: "r",
                      in: this._keysEqual(keys, "$$el", "$$r"),
                    },
                  },
                },
              },
            },
          },
        },
      });
    } else {
      // An item without objects matches as BSON compares (`$in`); one that
      // holds objects whatever the order of their properties, as on the other
      // adapters (not BSON equality, which would let an item sent in another
      // property order remove nothing)
      const scalars = input.filter((item) => !holdsObject(item));
      const equal = distinctItems(input.filter(holdsObject)).map((item) =>
        equalsItem("$$el", item),
      );
      if (scalars.length > 0) equal.unshift({ $in: ["$$el", literal(scalars)] });
      this._set(key, { $filter: { input: stored, as: "el", cond: { $not: anyOf(equal) } } });
    }
  }
}

/**
 * Whether a plain-object patch value replaces the stored object instead of
 * merging into it: a `@db.json` object, or a union of objects / `T | null`
 * whose member may switch; a `db.geoPoint` in its GeoJSON
 * storage form (it may replace a stored coordinate pair). A
 * field the patcher cannot type (e.g. under a `@db.column` name) keeps the
 * merge.
 */
function replacesWhole(value: unknown, type: TAtscriptAnnotatedType | undefined): boolean {
  if (isGeoJsonPoint(value)) return true;
  if (!type || !isPlainObject(value)) return false;
  return type.metadata?.has("db.json") || type.type.kind === "union";
}

/**
 * A `db.geoPoint` as the adapter's formatter stores it — a GeoJSON Point:
 * one value, never an array patch (not an operator object without
 * operators, which would write nothing).
 */
function isGeoJsonPoint(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    value.type === "Point" &&
    Array.isArray(value.coordinates) &&
    Object.keys(value).length === 2
  );
}
