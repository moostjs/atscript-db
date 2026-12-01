import {
  aggregateColumns,
  evaluateExpr,
  stableJson,
  toDecimalString,
  type DbControls,
  type FilterExpr,
  type TDbFieldMeta,
  type TExprAggregate,
  type TFirstLast,
  type TRowOrderKey,
} from "@atscript/db";
import { type AggregateExpr, assertAggregateFn, resolveAlias } from "@atscript/db/agg";
import { bucketer } from "@uniqu/core";
import type { NullsPlacement } from "@uniqu/core";

import { buildMemoryPredicate, pathReader } from "./memory-filter";
import { cloneValue } from "./memory-clone";
import { compareLeaves, compareSortKey, paginate, setPath, sortRows } from "./memory-engine";

type TRow = Record<string, unknown>;

/**
 * The in-memory grouping engine behind {@link MemoryAdapter.aggregate}: a pure
 * function over already-filtered rows (nested PHYSICAL documents), so stored
 * and provider (read-through) mode share it unchanged. Pipeline: group →
 * accumulate → `$having` → `$sort` → `$skip`/`$limit`, or → `$count` (the
 * groups that survive `$having`).
 *
 * Decisions (the SQL adapters' semantics):
 * - null and missing form ONE group; a calendar-bucket key is the
 *   `@uniqu/core` kernel label (the SQLite UDF runs the same kernel);
 * - `sum` / `avg` over no numeric value are `null`; `min` / `max` order with
 *   the `$sort` comparator; over a decimal (since 0.1.207) all four are
 *   exact and by value ({@link decimalAccumulator}); `countDistinct` counts distinct non-null values
 *   by group identity (below) — over a field list (since 0.1.168), distinct
 *   combinations, a row with any null / missing field not counted; any other
 *   `$fn` is `INVALID_QUERY`;
 * - a conditional aggregate (`$where`, since 0.1.168) feeds its accumulator
 *   only the rows its condition matches — the adapter's own filter predicate
 *   ({@link buildMemoryPredicate}), so it reads like the query filter;
 * - a two-level aggregate (`controls.$from`, since 0.1.168) groups the rows
 *   of its inner level (this function over `$from`) by the outer controls —
 *   every inner column (an inner `$groupBy` key at its path, an inner alias
 *   at the top) is read like a field of a table row; an inner decimal
 *   aggregate's exact text compares by value in the outer conditions
 *   ({@link conditionsFor}, since 0.1.207);
 * - group identity is type-tagged: `1` and `"1"` never share a group (a
 *   number and a bigint of one value do), `Date`s group by instant, JSON
 *   values by a key-order-independent serialization;
 * - the returned rows carry exactly what `$select` asks for (every group key
 *   without one), nested like Mongo's `$project` yields them, with
 *   object-valued leaves copied so no store-owned value escapes.
 */
export function aggregateRows(rows: readonly TRow[], controls: DbControls): TRow[] {
  // Two-level aggregate: the outer level reads the inner level's rows.
  if (controls.$from) rows = aggregateRows(rows, controls.$from);
  const predicate = conditionsFor(controls.$from);
  const $select = controls.$select;
  const groupBy = (controls.$groupBy as string[] | undefined) ?? [];
  // Every accumulated per-group value, in `UniquSelect.computedAliases` order
  // (aggregates, row-level expression aggregates, `first` / `last`); group-level
  // expressions are evaluated afterwards.
  const entries: Array<{ alias: string; create: () => TAccumulator }> = [
    ...($select?.aggregates ?? []).map((expr) => ({
      alias: resolveAlias(expr),
      create: conditional(
        accumulatorFactory(expr, $select?.sources),
        expr.$where as FilterExpr | undefined,
        predicate,
      ),
    })),
    ...($select?.exprAggregates ?? []).map((e) => ({
      alias: e.alias,
      create: conditional(exprAccumulatorFactory(e), e.where, predicate),
    })),
    ...($select?.firstLast ?? []).map((fl) => ({
      alias: fl.alias,
      create: firstLastFactory(fl, $select?.rowOrder ?? []),
    })),
  ];
  const aliases = entries.map((e) => e.alias);
  const groupExprs = ($select?.exprs ?? []).map((e) => ({
    alias: e.alias,
    expr: e.expr,
    // leaves are aliases of the group row or grouped columns (read off the row, once per name)
    readers: new Map(e.names.map((name) => [name, pathReader(name)] as const)),
  }));
  const keyReaders = groupBy.map((key) => groupKeyReader(key, controls));
  const accumulators = entries.map((e) => e.create);
  const newGroup = (values: unknown[]): TGroup => ({
    values,
    accs: accumulators.map((create) => create()),
  });

  // ── group + accumulate (one pass) ───────────────────────────────────────
  let groups: Iterable<TGroup>;
  if (keyReaders.length === 0) {
    // No `$groupBy`: the whole (possibly empty) input is one group — SQL's
    // aggregate without GROUP BY always yields one row.
    const group = newGroup([]);
    for (const row of rows) {
      for (const acc of group.accs) acc.add(row);
    }
    groups = [group];
  } else {
    const byIdentity = new Map<string, TGroup>();
    for (const row of rows) {
      const values = keyReaders.map((read) => read(row));
      const identity = groupIdentity(values);
      let group = byIdentity.get(identity);
      if (!group) {
        group = newGroup(values);
        byIdentity.set(identity, group);
      }
      for (const acc of group.accs) acc.add(row);
    }
    groups = byIdentity.values();
  }

  // ── one internal row per group: every group key + every alias ─────────────
  // (an accumulator with an `exact()` output — a decimal's — keeps it aside;
  // `$having` and `$sort` compare its numeric `result()`)
  let out: TRow[] = [];
  const exactOf = new Map<TRow, TRow>();
  for (const { values, accs } of groups) {
    const row: TRow = {};
    for (let i = 0; i < groupBy.length; i++) {
      setPath(row, groupBy[i]!, values[i]);
    }
    for (let i = 0; i < aliases.length; i++) {
      const acc = accs[i]!;
      row[aliases[i]!] = acc.result();
      if (acc.exact) {
        let exact = exactOf.get(row);
        if (!exact) exactOf.set(row, (exact = {}));
        exact[aliases[i]!] = acc.exact();
      }
    }
    // Group-level expressions, in dependency order: leaves are aliases or group keys.
    for (const e of groupExprs) {
      row[e.alias] = evaluateExpr(e.expr, (name) =>
        Object.hasOwn(row, name) ? row[name] : e.readers.get(name)!(row),
      );
    }
    out.push(row);
  }

  // ── $having: the memory filter over the group rows ───────────────────────
  const having = controls.$having as FilterExpr | undefined;
  if (having) {
    out = out.filter(predicate(having));
  }

  if (controls.$count) {
    return [{ count: out.length }];
  }

  // ── $sort (stable: ties keep first-seen group order) → $skip / $limit ────
  const paged = paginate(
    sortRows(
      out,
      controls.$sort as Partial<Record<string, 1 | -1>> | undefined,
      undefined,
      undefined,
      controls.$nulls as Partial<Record<string, NullsPlacement>> | undefined,
    ),
    controls.$skip as number | undefined,
    controls.$limit as number | undefined,
  );

  // ── output columns (what `$select` asks for), copied in the same pass ────
  const fields = ($select === undefined ? groupBy : ($select.asArray ?? [])).map(
    (field) => [field, pathReader(field)] as const,
  );
  const outputAliases =
    $select === undefined
      ? []
      : [...($select.buckets ?? []).map((b) => b.alias), ...$select.computedAliases];
  return paged.map((row) => {
    const picked: TRow = {};
    for (const [field, read] of fields) {
      setPath(picked, field, copyValue(read(row) ?? null));
    }
    const exact = exactOf.get(row);
    for (const alias of outputAliases) {
      picked[alias] = exact && Object.hasOwn(exact, alias) ? exact[alias] : copyValue(row[alias]);
    }
    return picked;
  });
}

/** Group values and min / max results may be store-owned objects (JSON values): hand back copies. */
function copyValue(value: unknown): unknown {
  return value !== null && typeof value === "object" ? cloneValue(value) : value;
}

// ── Group keys ────────────────────────────────────────────────────────────────

interface TGroup {
  /** The group's key values, in `$groupBy` order (`null` for missing). */
  values: unknown[];
  /** One accumulator per `$select` aggregate, in order. */
  accs: TAccumulator[];
}

/** Reads one `$groupBy` key off a row: a bucket alias → its label, a path → its value. */
function groupKeyReader(key: string, controls: DbControls): (row: TRow) => unknown {
  const bucket = controls.$select?.bucketByAlias(key);
  if (bucket) {
    // Prepared once per query; the per-row call is the kernel's cheap path.
    const label = bucketer(bucket.unit, bucket.tz, bucket.weekStart);
    const read = pathReader(bucket.field);
    return (row) => label(read(row) as number | bigint | null | undefined);
  }
  const read = pathReader(key);
  return (row) => read(row) ?? null;
}

/**
 * The identity of a group's key values: one {@link identityToken} per key,
 * length-prefixed when there are several, so no value can forge a separator.
 */
function groupIdentity(values: readonly unknown[]): string {
  if (values.length === 1) return identityToken(values[0]);
  let identity = "";
  for (const value of values) {
    const token = identityToken(value);
    identity += `${token.length}:${token}`;
  }
  return identity;
}

/** A type-tagged identity token for one key value (see {@link aggregateRows}). */
function identityToken(value: unknown): string {
  if (value === null || value === undefined) return "z";
  if (value instanceof Date) return `D${value.getTime()}`;
  switch (typeof value) {
    case "string":
      return `s${value}`;
    case "number":
    case "bigint":
      // String(-0) === "0" (one group, as in SQL); NaN / ±Infinity keep their own groups.
      return `n${String(value)}`;
    case "boolean":
      return value ? "b1" : "b0";
    default:
      return `j${stableJson(value)}`;
  }
}

// ── Accumulators ──────────────────────────────────────────────────────────────

interface TAccumulator {
  add(row: TRow): void;
  /** The group's value as `$having` / `$sort` compare it. */
  result(): unknown;
  /** The value the row answers, when it is not {@link result} (a decimal's exact text). */
  exact?(): unknown;
}

/** Numeric value of a measure, or `undefined` for null / missing / non-numeric. */
function numericValue(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isNaN(value) ? undefined : value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isNaN(n) ? undefined : n;
  }
  return undefined;
}

/**
 * An accumulator fed only the rows `where` matches (a conditional aggregate,
 * since 0.1.168; `predicate` — {@link conditionsFor}) — `create` unchanged
 * without a condition.
 */
function conditional(
  create: () => TAccumulator,
  where: FilterExpr | undefined,
  predicate: (filter: FilterExpr) => (row: TRow) => boolean,
): () => TAccumulator {
  if (where === undefined) return create;
  const matches = predicate(where);
  return () => {
    const acc = create();
    return {
      add: (row) => {
        if (matches(row)) acc.add(row);
      },
      result: () => acc.result(),
      ...(acc.exact && { exact: () => acc.exact!() }),
    };
  };
}

/**
 * The predicate of a level's conditions (`$where`, `$having`): the memory
 * filter — at the outer level of a two-level aggregate (`inner` = `$from`),
 * over its rows with the inner decimal aggregates' columns read as numbers
 * (since 0.1.207): an inner row carries such a value's exact text
 * ({@link decimalAccumulator}), the core hands a comparand of it over as a
 * number (its `$having` rule), and `"0.30"` must equal `0.3`.
 */
function conditionsFor(
  inner: DbControls | undefined,
): (filter: FilterExpr) => (row: TRow) => boolean {
  const select = inner?.$select;
  const decimals = (select?.aggregates ?? [])
    .filter((expr) => isDecimalAccumulated(expr, select!.sources))
    .map((expr) => resolveAlias(expr));
  if (decimals.length === 0) return buildMemoryPredicate;
  return (filter) => {
    const matches = buildMemoryPredicate(filter);
    return (row) => {
      const byValue: TRow = { ...row };
      for (const column of decimals) {
        if (typeof byValue[column] === "string") byValue[column] = Number(byValue[column]);
      }
      return matches(byValue);
    };
  };
}

/** `sum` / `avg` / `min` / `max` over a per-row arithmetic expression; NULL results are skipped like NULL fields. */
function exprAccumulatorFactory(e: TExprAggregate): () => TAccumulator {
  const readers = new Map(e.names.map((name) => [name, pathReader(name)] as const));
  return fnAccumulator(e.fn, (row) => evaluateExpr(e.expr, (field) => readers.get(field)!(row)));
}

/**
 * `first` / `last`: the value of `fl.column` on the group's representative
 * row — the least (`first`) or greatest (`last`) row by `rowOrder` (NULL
 * smallest unless the key carries a `nulls` placement; the primary key is the final key, so the pick is deterministic).
 */
function firstLastFactory(fl: TFirstLast, rowOrder: readonly TRowOrderKey[]): () => TAccumulator {
  const keys = rowOrder.map((k) => ({ read: pathReader(k.column), desc: k.desc, nulls: k.nulls }));
  const read = pathReader(fl.column);
  const sign = fl.fn === "first" ? -1 : 1;
  const compare = (a: TRow, b: TRow) => {
    for (const k of keys) {
      const c = compareSortKey(k.read(a), k.read(b), k.desc, k.nulls);
      if (c !== 0) return c;
    }
    return 0;
  };
  return () => {
    let best: TRow | undefined;
    return {
      add: (row) => {
        if (best === undefined || compare(row, best) * sign > 0) best = row;
      },
      result: () => (best === undefined ? null : copyValue(read(best) ?? null)),
    };
  };
}

/**
 * `sum` / `avg` / `min` / `max` over the values `read` yields per row — a
 * field's, or a per-row expression's. `sum` / `avg` skip non-numeric values
 * and are `null` over none; `min` / `max` skip null / missing and order with
 * the `$sort` comparator.
 */
function fnAccumulator(
  fn: "sum" | "avg" | "min" | "max",
  read: (row: TRow) => unknown,
): () => TAccumulator {
  if (fn === "sum" || fn === "avg") {
    return () => {
      let sum = 0;
      let n = 0;
      return {
        add: (row) => {
          const v = numericValue(read(row));
          if (v !== undefined) {
            sum += v;
            n++;
          }
        },
        result: () => (n === 0 ? null : fn === "avg" ? sum / n : sum),
      };
    };
  }
  const sign = fn === "min" ? -1 : 1;
  return () => {
    let best: unknown = null;
    return {
      add: (row) => {
        const v = read(row);
        if (v == null) return;
        if (best === null || compareLeaves(v, best) * sign > 0) best = v;
      },
      result: () => best,
    };
  };
}

/**
 * `countDistinct` over a field list: distinct combinations by their
 * length-prefixed {@link identityToken}s (type-tagged — `1` and `"1"`
 * differ; no value forges a separator); a row with any null / missing field
 * is not counted (SQL's `COUNT(DISTINCT a, b)`).
 */
function distinctListFactory(fields: readonly string[]): () => TAccumulator {
  const readers = fields.map((field) => pathReader(field));
  return () => {
    const seen = new Set<string>();
    return {
      add: (row) => {
        let identity = "";
        for (const read of readers) {
          const v = read(row);
          if (v == null) return;
          const token = identityToken(v);
          identity += `${token.length}:${token}`;
        }
        seen.add(identity);
      },
      result: () => seen.size,
    };
  };
}

/**
 * Resolves a plain aggregate (`first` / `last` are {@link firstLastFactory}'s)
 * to an accumulator factory (one accumulator per group; a `$where` is applied
 * by {@link conditional}). Validated up front, so an unknown `$fn` is
 * rejected even when there are no rows. `sources` are the descriptors of the
 * columns read (a decimal's `sum` / `avg` / `min` / `max` is exact).
 */
function accumulatorFactory(
  expr: AggregateExpr,
  sources: ReadonlyMap<string, TDbFieldMeta> | undefined,
): () => TAccumulator {
  assertAggregateFn(expr.$fn);
  if (typeof expr.$field !== "string") return distinctListFactory(aggregateColumns(expr));
  const field = expr.$field;
  const read = pathReader(field);
  if (expr.$fn === "count") {
    // `count(*)` counts rows, `count(f)` non-null values.
    const all = field === "*";
    return () => {
      let n = 0;
      return {
        add: (row) => {
          if (all || read(row) != null) n++;
        },
        result: () => n,
      };
    };
  }
  if (expr.$fn === "countDistinct") {
    // Distinct non-null values, by group identity: a string or boolean is
    // its own identity; numbers / bigints / `Date`s / JSON values are
    // tokenized (a number and a bigint of one value, one instant, one JSON
    // value count once) in a set of their own, so no token meets a string.
    return () => {
      const plain = new Set<unknown>();
      const tokens = new Set<string>();
      return {
        add: (row) => {
          const v = read(row);
          if (v == null) return;
          if (typeof v === "string" || typeof v === "boolean") plain.add(v);
          else tokens.add(identityToken(v));
        },
        result: () => plain.size + tokens.size,
      };
    };
  }
  const fn = expr.$fn as "sum" | "avg" | "min" | "max";
  return isDecimalAccumulated(expr, sources)
    ? decimalAccumulator(fn, read)
    : fnAccumulator(fn, read);
}

/** Whether `expr` (a single-field aggregate) is a `sum` / `avg` / `min` / `max` of a decimal — {@link decimalAccumulator}'s. */
function isDecimalAccumulated(
  expr: AggregateExpr,
  sources: ReadonlyMap<string, TDbFieldMeta> | undefined,
): boolean {
  return (
    expr.$fn !== "count" &&
    expr.$fn !== "countDistinct" &&
    sources?.get(expr.$field as string)?.designType === "decimal"
  );
}

// ── Decimals ──────────────────────────────────────────────────────────────────

/** A decimal as a scaled integer: `"-1.50"` → `{ units: -150n, scale: 2 }`. */
interface TScaled {
  units: bigint;
  scale: number;
}

/** A decimal's text, as `decimal` values are validated (`-12.50`). */
const DECIMAL_TEXT = /^([+-]?)(\d+)(?:\.(\d+))?$/;

/**
 * A stored decimal as a {@link TScaled}; `undefined` for a value that is no
 * decimal text (never written through the table) — skipped, as a number
 * `sum` skips a non-number.
 */
function parseDecimal(value: unknown): TScaled | undefined {
  if (typeof value === "bigint") return { units: value, scale: 0 };
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const match = DECIMAL_TEXT.exec(toDecimalString(value) as string);
  if (!match) return undefined;
  const units = BigInt(match[2]! + (match[3] ?? ""));
  return { units: match[1] === "-" ? -units : units, scale: match[3]?.length ?? 0 };
}

/** `value` at the larger `scale` (never smaller than its own). */
function scaledTo(value: TScaled, scale: number): bigint {
  return value.units * 10n ** BigInt(scale - value.scale);
}

/** A {@link TScaled} as decimal text, at its scale (`{ 10n, 2 }` → `"0.10"`). */
function formatDecimal({ units, scale }: TScaled): string {
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, "0");
  const text = scale > 0 ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
  return units < 0n ? `-${text}` : text;
}

/**
 * `sum` / `avg` / `min` / `max` of a decimal field (stored as its text), since
 * 0.1.207 — exact, like the SQL engines' DECIMAL: `sum` adds the values as
 * scaled integers (the result keeps the largest scale, `"0.10"`); `avg` is
 * that sum over the count, written with 15 significant digits; `min` / `max`
 * compare by value and answer the stored text. `$having` / `$sort` compare
 * the value as a number ({@link TAccumulator.result}).
 */
function decimalAccumulator(
  fn: "sum" | "avg" | "min" | "max",
  read: (row: TRow) => unknown,
): () => TAccumulator {
  if (fn === "sum" || fn === "avg") {
    return () => {
      let sum: TScaled = { units: 0n, scale: 0 };
      let n = 0;
      const value = () => (n === 0 ? null : Number(formatDecimal(sum)) / (fn === "avg" ? n : 1));
      return {
        add: (row) => {
          const v = parseDecimal(read(row));
          if (v === undefined) return;
          const scale = Math.max(sum.scale, v.scale);
          sum = { units: scaledTo(sum, scale) + scaledTo(v, scale), scale };
          n++;
        },
        result: value,
        exact: () => {
          if (n === 0) return null;
          // the average to the 15 significant digits a double holds exactly
          return fn === "sum"
            ? formatDecimal(sum)
            : toDecimalString(Number(value()!.toPrecision(15)));
        },
      };
    };
  }
  const sign = fn === "min" ? -1 : 1;
  return () => {
    let best: { stored: unknown; value: TScaled } | undefined;
    return {
      add: (row) => {
        const stored = read(row);
        const value = parseDecimal(stored);
        if (value === undefined) return;
        const scale = Math.max(value.scale, best?.value.scale ?? 0);
        const order = best
          ? Math.sign(Number(scaledTo(value, scale) - scaledTo(best.value, scale)))
          : sign;
        if (order * sign > 0) best = { stored, value };
      },
      result: () => (best === undefined ? null : Number(formatDecimal(best.value))),
      exact: () => best?.stored ?? null,
    };
  };
}
