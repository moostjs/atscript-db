import { flattenAnnotatedType } from "@atscript/typescript/utils";
import type { TAtscriptAnnotatedType, TAtscriptTypeObject } from "@atscript/typescript/utils";
import type { AggregateQuery, FilterExpr, UniqueryControls } from "@uniqu/core";

import { invalidQuery } from "../db-error";
import { checkAggregateExprs, computedAliases, computedParts } from "../query/aggregate-expr";
import { isJsonValueField, jsonValueAncestor, resolveComputedSelect } from "../query/buckets";
import {
  comparandOf,
  guardFilterValues,
  guardHavingValues,
  mapComparands,
} from "../query/filter-values";
import { rewritePatterns } from "../query/integer-regex";
import { normalizeFilterEquality } from "../query/normalize-filter";
import { NullsSource } from "../query/nulls";
import { rewriteObjectNullTests } from "../query/object-null";
import { aggregateColumns, UniquSelect } from "../query/uniqu-select";
import { exactKindOf } from "../shared/exact";
import { isUnstored, stopAtUnstored } from "../shared/nav-relation";
import { resolveDesignType } from "../shared/union-shape";
import type { TableMetadata } from "../table/table-metadata";
import type { DbControls, TDbEmptyValues, TDbFieldMeta } from "../types";
import { aggregateRows } from "./aggregate";
import { withUnknown } from "./empty-values";
import { compileProjection, paginate, setPath, sortRows } from "./engine";
import { buildMemoryPredicate, getPath } from "./filter";

type TRow = Record<string, unknown>;

/** A query as `@uniqu/url` parses it. */
export interface TRowsQuery {
  filter?: FilterExpr;
  controls?: Record<string, unknown>;
}

/** The controls of {@link RowsModel.find}; any other is refused, not ignored. */
const FIND_CONTROLS = new Set(["$sort", "$nulls", "$skip", "$limit"]);
/** The controls of {@link RowsModel.aggregate}. */
const AGGREGATE_CONTROLS = new Set([
  ...FIND_CONTROLS,
  "$select",
  "$groupBy",
  "$having",
  "$rowOrder",
  "$count",
]);

/**
 * Queries over plain rows of one table that are not in a database: the ones a
 * client got from its server. `type` is the model as `/meta` serves it, and the
 * rows have its names.
 *
 * It answers like the memory adapter, with the same functions: comparands take
 * the kind of their field, `decimal` and `long` compare by value, a pattern on
 * a whole number reads its digits. With `emptyValues` a row without a value is
 * treated as in that database. What it cannot answer for sure it refuses
 * with a `DbError` (`INVALID_QUERY`): an unknown field or control, a relational
 * predicate, a path into a list or a JSON value.
 */
export class RowsModel {
  /** The facts of the model that the query functions ask a table for. */
  private readonly _meta: TableMetadata;
  private readonly _exact: ReadonlySet<string>;
  private readonly _nulls: NullsSource;

  constructor(
    type: TAtscriptAnnotatedType,
    private readonly _primaryKeys: readonly string[],
    private readonly _emptyValues?: TDbEmptyValues,
  ) {
    const flatMap = flattenAnnotatedType(type as TAtscriptAnnotatedType<TAtscriptTypeObject>, {
      excludePhantomTypes: true,
      stopAt: stopAtUnstored,
    });
    const fields = new Map<string, TDbFieldMeta>();
    const jsonValueParents = new Set<string>();
    const navFields = new Set<string>();
    for (const [path, field] of flatMap) {
      if (!path) continue;
      if (isUnstored(field)) {
        navFields.add(path);
        continue;
      }
      const fd = fieldOf(path, field);
      fields.set(path, fd);
      if (isJsonValueField(fd)) jsonValueParents.add(path);
    }
    const inValue = (path: string) => jsonValueAncestor(path, jsonValueParents) !== undefined;
    const meta = {
      rootType: type,
      flatMap,
      navFields,
      physicalNames: new Set<string>(),
      descriptorByPath: fields,
      jsonValueParents,
      primaryKeys: _primaryKeys,
      dimensions: [],
      measures: [],
      quantityRefByField: new Map(),
      presence: (path: string) => (inValue(path) ? undefined : "nullable"),
      isNullable: () => true,
      objectLeaves: (path: string) =>
        fields.get(path)?.designType === "object" && !inValue(path)
          ? [...fields.keys()].filter(
              (key) =>
                key.startsWith(`${path}.`) &&
                fields.get(key)!.designType !== "object" &&
                !inValue(key),
            )
          : undefined,
    };
    this._meta = meta as unknown as TableMetadata;
    this._exact = new Set(
      [...fields.values()].filter((fd) => exactKindOf(fd.designType)).map((fd) => fd.path),
    );
    this._nulls = new NullsSource({
      meta: this._meta,
      tableName: "",
      isView: true,
      supported: true,
    });
  }

  /**
   * The rows that match, sorted (rows with equal values by the primary key) and
   * cut to `$skip` / `$limit` — and the number of all that match. The rows are
   * the given ones: {@link projector} applies a `$select`.
   */
  find(rows: readonly TRow[], query: TRowsQuery): { data: TRow[]; count: number } {
    const { $sort, $nulls, $skip, $limit } = checked(query.controls, FIND_CONTROLS);
    const matching = this._matching(rows, query.filter);
    const sort = this._sort($sort, (key) => this._scalar(key, "$sort"));
    let nulls = this._nulls.resolveSort(sort, $nulls);
    if (this._emptyValues === "unknown-last") {
      const own = Object.entries(sort ?? {}).map(([key, dir]) => [
        key,
        dir === 1 ? "last" : "first",
      ]);
      nulls = { ...Object.fromEntries(own), ...nulls };
    }
    const sorted = sortRows(matching, sort, undefined, undefined, nulls, this._exact);
    const data = paginate(sorted, $skip as number, $limit as number);
    return { data, count: matching.length };
  }

  /** Applies a `$select` to a row: a copy of it with the fields asked for. */
  projector(select: unknown): (row: TRow) => TRow {
    const projection = this._projection(select);
    const project = compileProjection(projection, { clone: true });
    const below = Object.keys(projection ?? {}).filter(
      (key) => projection![key] && key.includes("."),
    );
    if (below.length === 0) return project;
    // A field of an object that is `null`: the row has the object, as SQL databases answer it
    return (row) => {
      const out = project(row);
      for (const key of below) {
        const parts = key.split(".");
        for (let i = 1; i < parts.length; i++) {
          const parent = parts.slice(0, i).join(".");
          if (getPath(row, parent) === null) setPath(out, parent, null);
        }
      }
      return out;
    };
  }

  /** The groups of a `$groupBy`, or the one row of totals without it. */
  aggregate(rows: readonly TRow[], query: TRowsQuery): TRow[] {
    const given = checked(query.controls, AGGREGATE_CONTROLS);
    const controls = { ...given, $groupBy: given.$groupBy ?? [] } as AggregateQuery["controls"];
    const meta = this._meta;
    const { buckets, exprs, rowOrder } = resolveComputedSelect(controls, meta, true);
    const aliases = computedAliases(controls.$select);
    const known = (key: string) => {
      if (!aliases.has(key)) this._scalar(key, "$groupBy");
    };
    controls.$groupBy.forEach(known);
    for (const { field } of [...buckets, ...(rowOrder ?? [])]) this._scalar(field, "$select");
    for (const { level, names } of exprs) {
      for (const name of names)
        if (level === "row" || !aliases.has(name)) this._scalar(name, "$select");
    }
    checkAggregateExprs(meta, { controls } as AggregateQuery, exprs, rowOrder);
    guardHavingValues(meta, controls);
    const condition = (where: FilterExpr) => this._comparable(where);
    const select = (controls.$select as unknown[] | undefined)?.map((item) => {
      const entry = item as { $field?: string | string[]; $where?: FilterExpr };
      if (typeof item === "string") known(item);
      else if (entry.$field) {
        for (const field of aggregateColumns(entry as { $field: string })) {
          this._scalar(field, "$select");
        }
      }
      return entry.$where ? { ...entry, $where: condition(entry.$where) } : item;
    });
    const computed = computedParts(
      {
        column: (name) => name,
        fdOf: (name) => meta.descriptorByPath.get(name),
        condition,
        aliases,
        tieBreak: this._primaryKeys,
      },
      exprs,
      this._nulls.resolveRowOrder(rowOrder),
      controls.$select,
    );
    const $sort = this._sort(controls.$sort, known, false);
    return aggregateRows(
      this._matching(rows, query.filter),
      {
        ...controls,
        $sort,
        $nulls: this._nulls.resolveSort($sort, controls.$nulls, aliases),
        $having: controls.$having && this._comparable(controls.$having, aliases),
        $rowOrder: undefined,
        $select:
          select &&
          new UniquSelect(
            select as UniqueryControls["$select"],
            undefined,
            buckets.map((b) => ({ ...b, fd: meta.descriptorByPath.get(b.field)! })),
            computed,
          ),
      } as unknown as DbControls,
      this._exact,
    );
  }

  /** The number of rows that match. */
  count(rows: readonly TRow[], filter: FilterExpr | undefined): number {
    return this._matching(rows, filter).length;
  }

  private _matching(rows: readonly TRow[], filter: FilterExpr | undefined): TRow[] {
    if (!filter || Object.keys(filter).length === 0) return [...rows];
    const wanted = this._comparable(normalizeFilterEquality(filter, this._meta));
    return rows.filter(buildMemoryPredicate(wanted, undefined, this._exact));
  }

  /** A filter with the values and patterns of its fields' kinds; `aliases` are the columns that are no fields. */
  private _comparable(filter: FilterExpr, aliases?: ReadonlySet<string>): FilterExpr {
    const meta = this._meta;
    if (!aliases) guardFilterValues(meta, filter);
    const walk = (node: FilterExpr): FilterExpr => {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node)) {
        if (key === "$and" || key === "$or") out[key] = (value as FilterExpr[]).map(walk);
        else if (key === "$not") out[key] = walk(value as FilterExpr);
        else if (aliases?.has(key)) out[key] = value;
        else {
          const step = comparandOf(meta, this._field(key, key));
          out[key] = step ? mapComparands(value, step) : value;
        }
      }
      return out as FilterExpr;
    };
    const wanted = walk(rewriteObjectNullTests(rewritePatterns(filter, meta), meta));
    return this._emptyValues ? withUnknown(wanted) : wanted;
  }

  private _sort(
    sort: unknown,
    check: (key: string) => void,
    byKey = true,
  ): Record<string, 1 | -1> | undefined {
    const entries = Object.entries((sort ?? {}) as Record<string, 1 | -1>);
    if (entries.length === 0) return undefined;
    const out: Record<string, 1 | -1> = {};
    for (const [key, dir] of entries) {
      check(key);
      if (dir !== 1 && dir !== -1) throw invalidQuery("$sort", "expected 1 or -1");
      out[key] = dir;
    }
    // Rows that tie: the primary key decides, in the direction of the last key
    if (byKey) for (const key of this._primaryKeys) out[key] ??= entries.at(-1)![1];
    return out;
  }

  private _projection(select: unknown): Record<string, 0 | 1> | undefined {
    if (select === undefined) return undefined;
    const entries: [string, unknown][] = Array.isArray(select)
      ? select.map((name) => [name as string, 1])
      : Object.entries(select as object);
    if (entries.length === 0) return undefined;
    const first = !!entries[0]![1];
    for (const [name, flag] of entries) {
      if (typeof name !== "string" || !!flag !== first) {
        throw invalidQuery("$select", "expected fields to read, or fields to leave out");
      }
      this._field(name, "$select");
    }
    return Object.fromEntries(entries.map(([name]) => [name, first ? 1 : 0]));
  }

  /** The field `path`, not one inside a list or a JSON value. */
  private _field(path: string, at: string): TDbFieldMeta {
    const fd = this._meta.descriptorByPath.get(path);
    if (!fd || jsonValueAncestor(path, this._meta.jsonValueParents) !== undefined) {
      throw invalidQuery(at, `Unknown field "${path}"`);
    }
    return fd;
  }

  /** {@link _field}, one with a single value. */
  private _scalar(path: string, at: string): void {
    if (!SCALAR.has(this._field(path, at).designType)) {
      throw invalidQuery(at, `"${path}" holds no single value`);
    }
  }
}

const SCALAR: ReadonlySet<string> = new Set(["string", "number", "boolean", "decimal", "long"]);

/** `controls` without the ones that are not given. */
function checked(
  controls: Record<string, unknown> | undefined,
  known: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(controls ?? {})) {
    if (value === undefined) continue;
    if (!known.has(name)) throw invalidQuery(name, `${name} is not supported here`);
    out[name] = value;
  }
  return out;
}

function fieldOf(path: string, type: TAtscriptAnnotatedType): TDbFieldMeta {
  const { metadata } = type;
  const tuple = type.type.kind === "tuple" || type.type.kind === "intersection";
  const integral = metadata.has("db.default.increment") || metadata.has("db.default.now");
  return {
    path,
    physicalName: path,
    type,
    designType: metadata.has("db.json") || tuple ? "json" : resolveDesignType(type),
    defaultValue: integral ? { kind: "fn", fn: "increment" } : undefined,
  } as TDbFieldMeta;
}
