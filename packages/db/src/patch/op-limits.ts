import {
  formatValidatorMessage,
  ValidatorError,
  type TAtscriptAnnotatedType,
} from "@atscript/typescript/utils";
import type { FilterExpr } from "@uniqu/core";

import { DB_VALIDATOR_MESSAGES } from "../db-validator-messages";
import { getDbFieldOp } from "../ops";
import { getPath, isPlainObject } from "../shared/object";

/**
 * The limits (`@expect.min` and the like) of the numbers a patch changes with
 * `$inc` / `$dec` / `$mul`. The result exists only in the database, so the
 * limit is turned into one of the stored value: `$inc: n` keeps a field at or
 * below `max` exactly on the rows where it is at or below `max - n`.
 */
export interface TOpLimits {
  /** The rows whose results all keep the limits (logical paths). */
  within: FilterExpr;
  /** The other rows. */
  beyond: FilterExpr;
  /** The changed fields that have limits. */
  paths: string[];
  /** The patch that writes the results for the stored `row` of {@link beyond} as plain values. */
  resultsFor(row: Record<string, unknown>): Record<string, unknown>;
}

type TCompare = "$lt" | "$lte" | "$gt" | "$gte";

/** Each limit: the key of its value, and how a value inside it compares. */
const LIMITS = [
  ["expect.min", "minValue", "$gte"],
  ["expect.max", "maxValue", "$lte"],
  ["expect.exclusiveMin", "exclusiveMinValue", "$gt"],
  ["expect.exclusiveMax", "exclusiveMaxValue", "$lt"],
] as const;

/** The comparison with both sides negated. */
const MIRRORED = { $lt: "$gt", $lte: "$gte", $gt: "$lt", $gte: "$lte" } as const;
/** The comparison that holds where this one does not. */
const OPPOSITE = { $lt: "$gte", $lte: "$gt", $gt: "$lte", $gte: "$lt" } as const;

const HOLDS: Record<TCompare, (a: number, b: number) => boolean> = {
  $lt: (a, b) => a < b,
  $lte: (a, b) => a <= b,
  $gt: (a, b) => a > b,
  $gte: (a, b) => a >= b,
};

interface TChange {
  path: string;
  op: "inc" | "mul";
  by: number;
}

const resultOf = ({ op, by }: TChange, stored: number) =>
  op === "inc" ? stored + by : stored * by;

/** The {@link TOpLimits} of the valid logical patch `data`; `undefined` when it changes no field with limits. */
export function opLimitsOf(
  data: Record<string, unknown>,
  flatMap: ReadonlyMap<string, TAtscriptAnnotatedType>,
  mergePaths: ReadonlySet<string>,
): TOpLimits | undefined {
  const changes: Array<TChange & { limits: TLimit[] }> = [];
  const within: FilterExpr[] = [];
  const beyond: FilterExpr[] = [];

  const visit = (part: Record<string, unknown>, prefix: string) => {
    for (const key in part) {
      const value = part[key];
      if (!isPlainObject(value)) continue;
      const path = prefix + key;
      const change = getDbFieldOp(value);
      if (!change) {
        // An operator stands at the top or in merged objects only
        if (mergePaths.has(path)) visit(value, `${path}.`);
        continue;
      }
      const field: TChange = { path, op: change.op, by: change.value };
      // `$mul: 0` stores 0 in every row: the validator checked it
      if (field.op === "mul" && field.by === 0) continue;
      const limits = limitsOf(flatMap.get(path));
      if (limits.length === 0) continue;
      changes.push({ ...field, limits });
      const bounds = limits.map((limit) => storedBound(limit, field));
      const inside = { $and: bounds.map(([is, bound]) => ({ [path]: { [is]: bound } })) };
      const outside = bounds.map(([is, bound]) => ({ [path]: { [OPPOSITE[is]]: bound } }));
      // An empty field counts as 0
      const empty = { [path]: null };
      const emptyResult = resultOf(field, 0);
      if (limits.every(({ is, limit }) => HOLDS[is](emptyResult, limit))) {
        within.push({ $or: [inside, empty] } as FilterExpr);
        beyond.push(...(outside as FilterExpr[]));
      } else {
        within.push(inside as FilterExpr);
        beyond.push(...(outside as FilterExpr[]), empty as FilterExpr);
      }
    }
  };
  visit(data, "");
  if (changes.length === 0) return undefined;

  return {
    within: { $and: within } as FilterExpr,
    beyond: { $or: beyond } as FilterExpr,
    paths: changes.map(({ path }) => path),
    resultsFor(row) {
      const results: Record<string, unknown> = {};
      for (const change of changes) {
        const names = change.path.split(".");
        const name = names.pop()!;
        let at = results;
        for (const parent of names) at = (at[parent] ??= {}) as Record<string, unknown>;
        at[name] = refusedResult(change, Number(getPath(row, change.path) ?? 0));
      }
      return results;
    },
  };
}

/**
 * What `change` makes of a stored value outside of its limits. A result on an
 * exclusive limit is that limit: 128.01 - 28.01 is 99.99999999999999, which a
 * check of "less than 100" would let pass.
 */
function refusedResult(change: TChange & { limits: TLimit[] }, stored: number): number {
  const result = resultOf(change, stored);
  const error = Math.max(Math.abs(stored), Math.abs(result)) * Number.EPSILON * 2;
  const on = change.limits.find(
    ({ is, limit }) => (is === "$lt" || is === "$gt") && Math.abs(result - limit) <= error,
  );
  return on ? on.limit : result;
}

interface TLimit {
  is: TCompare;
  limit: number;
  int: boolean;
}

/** The limits of a number field (the validator refuses an operator on a union, `T | null` included). */
function limitsOf(type: TAtscriptAnnotatedType | undefined): TLimit[] {
  if (!type) return [];
  const { metadata } = type;
  const int = metadata.has("expect.int");
  return LIMITS.flatMap(([key, prop, is]) => {
    const value = metadata.get(key) as number | Record<string, number> | undefined;
    if (value === undefined) return [];
    return [{ is, limit: typeof value === "number" ? value : value[prop]!, int }];
  });
}

/** What the stored value must be, so that `change` keeps the limit. */
function storedBound({ is, limit, int }: TLimit, { op, by }: TChange): [TCompare, number] {
  const compare = op === "mul" && by < 0 ? MIRRORED[is] : is;
  // (a tiny factor divides past the largest number, which no database compares with)
  const bound = finite(op === "inc" ? limit - by : limit / by);
  // Whole numbers: the next one inside, as an integer column compares only those
  const whole = int || (op === "inc" && Number.isInteger(limit) && Number.isInteger(by));
  if (whole) return [compare, compare === "$lte" || compare === "$gt" ? floor(bound) : ceil(bound)];
  // Fractions: a stored 0.1 may take 0.9 more up to 1, but 1 - 0.9 is
  // 0.09999999999999998. A result equal to the limit keeps an inclusive one,
  // so its bound gives way by that rounding error.
  if (compare === "$lt" || compare === "$gt") return [compare, bound];
  const error = Math.abs(op === "inc" ? limit : bound) * Number.EPSILON;
  return [compare, finite(compare === "$lte" ? bound + error : bound - error)];
}

const finite = (n: number) => Math.min(Math.max(n, -Number.MAX_VALUE), Number.MAX_VALUE);
/** `Math.floor` / `Math.ceil` without `-0`. */
const floor = (n: number) => Math.floor(n) + 0;
const ceil = (n: number) => Math.ceil(n) + 0;

/**
 * `refused`, the error of a result as a plain value, as the caller gets it:
 * with the limit and without the result. The result would show the stored
 * number to somebody who may write the field and not read it.
 */
export function withoutResult(refused: ValidatorError): ValidatorError {
  return new ValidatorError(
    refused.errors.map((error) => {
      const code = `FIELD_OP_${error.code}` as keyof typeof DB_VALIDATOR_MESSAGES;
      const template = DB_VALIDATOR_MESSAGES[code];
      if (template === undefined) return error;
      const { actual: _, ...params } = error.params ?? {};
      const message = error.custom ? error.message : formatValidatorMessage(template, params);
      return { ...error, code, params, message };
    }),
  );
}
